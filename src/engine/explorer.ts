import type { Page } from 'playwright-core';
import { launchBrowser , contextSafety } from './browser.js';
import type { Engine } from './engines.js';
import type { RunConfig, RunResult, Finding, CapturedRequest, Step } from './types.js';
import { pickActions, verifyLive } from './planner.js';
import { isDangerous, linkIsDangerous, urlLooksDangerous, safeModeVerdict } from './safety.js';
export { linkIsDangerous } from './safety.js';
import { login, type OtpContext } from './auth.js';
import type { OtpSource } from '../otp/inbox.js';
import { makeGuard, sameOrigin, isAppUrl, type GuardOptions } from '../net/guard.js';
import { startEgressProxy } from '../net/egressProxy.js';
import type { BrowserContext } from 'playwright-core';

const MAX_CAPTURE_BYTES = 64 * 1024;
const MAX_CAPTURED = 2000; // network calls recorded per run (memory + run.json size)

/** Phase 4: extra browser contexts for device emulation. Same browser (so same egress proxy) + same URL guard; writes ALWAYS blocked. */
export interface PageTools {
  /** Queue a link found on a device page; the same filters as the main crawl apply (same origin, no dangerous links). */
  enqueue: (href: string, text: string) => boolean;
  /** how many write requests safe mode has blocked so far (Phase 10 form checks) */
  writesBlocked?: () => number;
  newDeviceContext: (emulation: { viewport: { width: number; height: number }; deviceScaleFactor: number; isMobile: boolean; hasTouch: boolean; userAgent: string }) => Promise<BrowserContext>; }
export interface ExploreDeps { email?: OtpSource; sms?: OtpSource; onPage?: (page: Page, tools: PageTools) => Promise<void>;
  /** Phase 9: runs once after login, before the crawl, in the same guarded page (plain-language instructions). */
  journey?: (page: Page, tools: PageTools & { writesBlocked: () => number; otp?: string }) => Promise<void>; notes?: (url: string) => string; videoDir?: string; shotsDir?: string; guard?: GuardOptions; chromeArgs?: string[]; }

/** Aborts every browser request (pages, redirects, images, scripts, XHR) to a blocked address. */
/** Methods that don't change server state. Everything else is a WRITE. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Aborts browser requests (pages, redirects, images, scripts, XHR) to blocked addresses, and, in safe mode,
 * every WRITE request (POST/PUT/PATCH/DELETE...) except during the login step. This is the hard backstop:
 * whatever gets clicked or submitted, it cannot change data on the customer's server without --aggressive.
 */
/**
 * Safe mode: background workers are switched off before any page script runs. SharedWorkers and WebSockets inside
 * workers are invisible to Playwright's request routing, so they could otherwise send writes unnoticed.
 */
const DISABLE_WORKERS = `(() => {
  const off = function () { throw new DOMException('Background workers are disabled by TestPilot safe mode', 'SecurityError'); };
  for (const k of ['Worker', 'SharedWorker']) { try { Object.defineProperty(globalThis, k, { value: off, writable: false, configurable: false }); } catch (e) {} }
})();`;

export interface WritePolicy {
  /** true = writes allowed (aggressive mode, or during login) */
  allowed: boolean;
  /** when set, writes are allowed ONLY to these app origins (login step) */
  onlyTo?: (url: string) => boolean;
}

export async function installGuard(context: BrowserContext, check: (u: string) => Promise<string | null>, onBlock: (url: string, why: string) => void,
  writes: WritePolicy, onWriteBlocked: (method: string, url: string, why?: string) => void) {
  await context.route('**/*', async route => {
    const req = route.request();
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return route.continue();
    const why = await check(url);
    if (why) { onBlock(url, why); return route.abort('blockedbyclient'); }
    const method = req.method();
    if (!writes.allowed) {
      if (!SAFE_METHODS.has(method)) { onWriteBlocked(method, url); return route.abort('blockedbyclient'); }
      // GETs that are really writes: method overrides, /delete, /archive, ?action=remove, GraphQL mutations...
      // EVERY resource type: scripts (JSONP), stylesheets, media, fonts and module imports can all hit /delete just as well
      if (urlLooksDangerous(url, req.headers())) { onWriteBlocked(method, url, 'looks like a write'); return route.abort('blockedbyclient'); }
    } else if (writes.onlyTo && !SAFE_METHODS.has(method) && !writes.onlyTo(url)) {
      onWriteBlocked(method, url, 'not the login site'); return route.abort('blockedbyclient');
    }
    return route.continue(); // redirect hops are NOT seen here; the egress proxy enforces those
  });
  // WebSockets: invisible to request routing, and real apps write over them (Socket.IO, Phoenix, ActionCable, GraphQL subscriptions).
  // Safe mode: every WebSocket is closed before it connects. Login: only to the login site.
  if (!writes.allowed) await context.addInitScript(DISABLE_WORKERS);
  await context.routeWebSocket(/.*/, ws => {
    const url = ws.url();
    if (writes.allowed && (!writes.onlyTo || writes.onlyTo(url.replace(/^ws/, 'http')))) { ws.connectToServer(); return; }
    onWriteBlocked('WEBSOCKET', url, 'WebSockets can carry writes'); ws.close({ code: 1008, reason: 'blocked by TestPilot safe mode' });
  });
}

/** Explores a web app breadth-first: visits pages, interacts with forms/buttons, records traffic and bugs. */
export async function explore(cfg: RunConfig, result: RunResult, deps: ExploreDeps = {}): Promise<{ otp: OtpContext | null }> {
  let otp: OtpContext | null = null;
  const maxPages = cfg.maxPages ?? 10;
  const origin = new URL(cfg.url).origin;
  const check = makeGuard({ allowPrivate: cfg.allowPrivate, ...deps.guard });
  const startBlock = await check(cfg.url);
  if (startBlock) throw new Error(startBlock);
  const blockedSeen = new Set<string>();
  const onBlock = (url: string, why: string) => {
    const k = new URL(url).origin;
    if (blockedSeen.has(k)) return; blockedSeen.add(k);
    result.findings.push({ type: 'http-error', severity: 'info', url, message: `Request blocked by URL guard: ${why}` });
  };
  // writes policy is shared by the browser guard AND the proxy (which also sees redirect hops and worker traffic for plain HTTP)
  const writes: WritePolicy = { allowed: !!cfg.aggressive };
  const blockedWrites = new Set<string>();
  const ourUrls = new Set<string>(); // URLs our proxy refused: their 403/502 is not an app bug
  let thirdPartyBlocked = 0; // e.g. analytics POSTs, Chrome's own sign-in/update calls: blocked silently, counted
  let writesBlockedCount = 0;
  const onWriteBlocked = (method: string, url: string, why?: string) => {
    writesBlockedCount++;
    let k = `${method} ${url}`; try { k = `${method} ${new URL(url).pathname}`; } catch {}
    if (blockedWrites.has(k)) return; blockedWrites.add(k);
    result.findings.push({ type: 'http-error', severity: 'info', url, message: `Safe mode blocked ${why ? `(${why}) ` : ''}a request that could change data: ${k}. Use --aggressive on staging to allow it.` });
  };
  const proxyPolicy = (method: string, url: string, headers: Record<string, string>): string | null => {
    if (writes.allowed) return writes.onlyTo && !['GET', 'HEAD', 'OPTIONS'].includes(method) && !writes.onlyTo(url) ? 'not the login site' : null;
    return safeModeVerdict(method, url, headers);
  };
  // EVERY run goes through the egress proxy (also local CLI runs with private targets): it is the one checkpoint all
  // browser traffic must cross, and it decrypts HTTPS so the safe-mode policy sees workers, redirects, scripts, fonts, WebSockets.
  const appOrigin = (u: string) => isAppUrl(u, cfg.url, cfg.apiOrigins ?? []) || (!!cfg.auth && isAppUrl(u, cfg.auth.loginUrl, cfg.apiOrigins ?? []));
  const proxy = await startEgressProxy({ ...deps.guard, allowPrivate: cfg.allowPrivate || deps.guard?.allowPrivate }, onBlock,
    [cfg.url, cfg.auth?.loginUrl].filter((x): x is string => !!x),
    (m, u, h) => { const why = proxyPolicy(m, u, h); if (why) ourUrls.add(u); if (why && appOrigin(u)) onWriteBlocked(m, u, why + ', at proxy'); else if (why) thirdPartyBlocked++; return why; },
    { upstream: cfg.upstreamProxy, insecureTls: cfg.insecureTls, insecureTlsHosts: (cfg.apiOrigins ?? []).flatMap(o => { try { return [new URL(o).hostname]; } catch { return []; } }), onTlsError: (u, code) => { ourUrls.add(u); add({ type: 'http-error', severity: 'major', url: u, message: `The site's TLS certificate was rejected (${code}). If this is a staging server with a self-signed certificate, re-run with --insecure-tls.` }); } });
  let browser; let launched_engine: Engine | undefined;
  try {
    const launched = await launchBrowser({ engine: cfg.engine, headless: cfg.headless ?? true, args: [...(proxy?.chromeArgs ?? []), ...(deps.chromeArgs ?? [])], proxy: proxy?.proxy });
    browser = launched.browser; launched_engine = launched.engine;
    if (!launched.sandboxed) result.findings.push({ type: 'page-crash', severity: 'info', url: cfg.url, message: 'Browser ran WITHOUT its sandbox (root + TESTPILOT_ALLOW_ROOT_BROWSER=1)' });
  } catch (e) { await proxy?.close(); throw e; }
  const engine = (launched_engine ?? 'chromium') as Engine;
  const ctxOpts = { serviceWorkers: 'block' as const, ...contextSafety(engine) };
  let context = await browser.newContext(deps.videoDir ? { ...ctxOpts, recordVideo: { dir: deps.videoDir, size: { width: 1280, height: 720 } } } : ctxOpts);
  let page: Page;
  await installGuard(context, check, onBlock, writes, onWriteBlocked);
  try { page = await context.newPage(); }
  catch (e: any) {
    if (!deps.videoDir) throw e;
    result.findings.push({ type: 'page-crash', severity: 'info', url: cfg.url, message: 'Video recording unavailable (run `npx playwright install ffmpeg`); continuing without video' });
    await context.close(); context = await browser.newContext(ctxOpts); await installGuard(context, check, onBlock, writes, onWriteBlocked); page = await context.newPage();
  }
  const add = (f: Finding) => result.findings.push(f);
  const deviceContexts: BrowserContext[] = [];
  let enqueue: PageTools['enqueue'] = () => false;
  const tools: PageTools = { enqueue: (h, t) => enqueue(h, t), writesBlocked: () => writesBlockedCount, newDeviceContext: async emu => {
    const c = await browser.newContext({ ...ctxOpts, ...emu }); deviceContexts.push(c);
    await installGuard(c, check, onBlock, { allowed: false }, onWriteBlocked); return c; } };

  // Errors that are just the page noticing OUR block (safe-mode write block / URL guard) are not app bugs.
  const ourBlock = (msg: string) => (blockedWrites.size > 0 || blockedSeen.size > 0) && /Failed to fetch|NetworkError|Load failed|ERR_BLOCKED_BY_CLIENT|net::ERR_FAILED|blocked by client/i.test(msg);
  page.on('console', m => { if (m.type() === 'error' && !ourBlock(m.text()) && !ourUrls.has(m.location()?.url ?? '')) add({ type: 'console-error', severity: 'minor', url: page.url(), message: m.text() }); });
  page.on('pageerror', e => { if (!ourBlock(e.message)) add({ type: 'page-crash', severity: 'major', url: page.url(), message: e.message }); });
  page.on('response', async res => {
    const req = res.request();
    const rt = req.resourceType();
    if (rt !== 'xhr' && rt !== 'fetch' && rt !== 'document') return;
    const cap: CapturedRequest = {
      method: req.method(), url: req.url(), headers: await req.allHeaders().catch(() => req.headers()), postData: req.postData() ?? undefined,
      status: res.status(), responseHeaders: res.headers(), pageUrl: page.url(),
    };
    // Bounded capture: skip bodies that announce themselves as large; keep at most 64 KB (in memory only, never persisted raw)
    const len = Number(res.headers()['content-length'] ?? NaN);
    if (!(len > MAX_CAPTURE_BYTES * 16)) { try { cap.responseSample = (await res.text()).slice(0, MAX_CAPTURE_BYTES); } catch {} }
    if (result.requests.length >= MAX_CAPTURED) { if (result.requests.length === MAX_CAPTURED) { result.requests.push(cap); add({ type: 'http-error', severity: 'info', url: page.url(), message: `Stopped recording network calls after ${MAX_CAPTURED} (the page keeps making requests).` }); } return; }
    result.requests.push(cap);
    if (res.headers()['x-testpilot']) { ourUrls.add(req.url()); return; } // our proxy's own refusal, not the app's answer
    if (res.status() >= 500) add({ type: 'http-error', severity: 'critical', url: req.url(), message: `${req.method()} ${new URL(req.url()).pathname} returned ${res.status()}` });
    else if (res.status() === 404 && rt === 'document') add({ type: 'broken-link', severity: 'major', url: req.url(), message: `404 from ${page.url()}` });
  });

  // Phase 14: a saved session: cookies for the site under test only (its own host), before anything loads
  if (cfg.sessionCookies?.length) await context.addCookies(cfg.sessionCookies.slice(0, 30).map(c => ({ name: c.name, value: c.value, url: new URL(c.path ?? '/', cfg.url).href, secure: cfg.url.startsWith('https:'), sameSite: 'Lax' as const }))).catch(() => {});

  if (cfg.auth) {
    // The login flow itself must POST (send OTP, verify), but ONLY to the login site (+ listed apiOrigins), never elsewhere.
    const loginUrl = cfg.auth.loginUrl;
    writes.allowed = true;
    writes.onlyTo = (u: string) => isAppUrl(u, loginUrl, cfg.apiOrigins ?? []);
    try { otp = await login(page, { ...cfg.auth, extraOrigins: cfg.apiOrigins }, deps, result); }
    catch (e: any) { add({ type: 'auth', severity: 'critical', url: cfg.auth.loginUrl, message: `Login failed: ${e.message}` }); result.auth ??= { loggedIn: false, identifier: cfg.auth.identifier ?? '', method: cfg.auth.otp ?? 'none', landedOn: page.url() }; }
    finally { writes.allowed = !!cfg.aggressive; writes.onlyTo = undefined; }
  }

  const deadline = Date.now() + (cfg.maxRunMs ?? 10 * 60_000);
  const killer = setTimeout(() => { result.findings.push({ type: 'page-crash', severity: 'info', url: cfg.url, message: `Run reached its ${Math.round((cfg.maxRunMs ?? 600_000) / 1000)} s time limit and was stopped; partial results below.` }); browser.close().catch(() => {}); }, Math.max(0, deadline - Date.now()));
  killer.unref?.();
  if (deps.journey) { try { await deps.journey(page, { ...tools, writesBlocked: () => writesBlockedCount, otp: otp?.code }); } catch (e: any) { add({ type: 'journey', severity: 'major', url: page.url(), message: `[instructions] Could not run the instructions: ${String(e?.message ?? e).slice(0, 200)}` }); } }

  const queue = [result.auth?.loggedIn ? result.auth.landedOn : cfg.url];
  const seen = new Set<string>();
  enqueue = (link, text) => {
    if (cfg.sameOriginOnly !== false && !sameOrigin(link, origin)) return false;
    if (linkIsDangerous(link, text)) return false;
    const k = link.split('#')[0]; if (seen.has(k) || queue.some(q => q.split('#')[0] === k)) return false;
    queue.push(link); return true;
  };
  try {
    while (queue.length && seen.size < maxPages && Date.now() < deadline && browser.isConnected()) {
      const url = queue.shift()!;
      const key = url.split('#')[0];
      if (seen.has(key)) continue;
      seen.add(key);
      if (await check(key)) continue; // never navigate to blocked URLs (finding recorded by the route guard if a page links/redirects there)
      result.pagesVisited.push(key);
      let navErr: any;
      for (let attempt = 0; attempt < 2; attempt++) {
        try { await page.goto(key, { waitUntil: 'networkidle', timeout: 20000 }); navErr = undefined; break; }
        catch (e: any) { navErr = e;
          // a failed page (redirect loop, crash) leaves Chrome finishing its error page: let it settle, so it can't
          // interrupt the next page; if THIS navigation was the one interrupted, try it once more
          await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {}); await page.waitForTimeout(250).catch(() => {});
          if (!/interrupted by another navigation/i.test(String(e?.message))) break; }
      }
      if (navErr) { add({ type: 'http-error', severity: 'major', url: key, message: navMessage(navErr) }); continue; }
      result.steps.push({ action: 'goto', url: key });
      // Stored XSS: a payload submitted earlier (form tests) executes when another page renders it
      if (await page.evaluate(() => (window as any).__tpxss === 1).catch(() => false)) {
        add({ type: 'form-validation', severity: 'critical', url: key, message: `Stored XSS: a test payload submitted earlier executed JavaScript when ${new URL(key).pathname} was opened`, repro: ['Submit the XSS probe from the form tests', `Open ${key}`, 'The payload runs in the page'] });
      }

      for (const { href: link, text } of await collectLinks(page)) {
        if (cfg.sameOriginOnly !== false && !sameOrigin(link, origin)) continue;
        if (linkIsDangerous(link, text)) continue; // GET /projects/7/delete, /logout, /unsubscribe?... are never followed
        if (!seen.has(link.split('#')[0])) queue.push(link);
      }
      const before = result.findings.length;
      await interact(page, cfg, result, deps.notes?.(key) ?? '');
      const fresh = result.findings.slice(before).filter(f => !f.screenshot && f.severity !== 'minor' && f.severity !== 'info');
      if (fresh.length && deps.shotsDir) {
        const path = `${deps.shotsDir}/page-${result.pagesVisited.length}.png`;
        await page.screenshot({ path, fullPage: true }).catch(() => {});
        fresh.forEach(f => { f.screenshot = path; });
      }
      if (deps.onPage) { await page.goto(key, { waitUntil: 'networkidle' }).catch(() => {}); await deps.onPage(page, tools); }
    }
  } finally {
    // Every cleanup step is independent: if the time-limit killer already closed the browser, context.close() can throw,
    // and that must never skip closing the browser or the egress proxy (that leaked a listening proxy).
    clearTimeout(killer);
    try {
      let video: ReturnType<Page['video']> = null;
      try { video = page.video(); } catch {}
      await context.close().catch(() => {});
      for (const c of deviceContexts) await c.close().catch(() => {});
      if (video) result.artifacts.push(await video.path().catch(() => ''));
      if (thirdPartyBlocked) result.findings.push({ type: 'http-error', severity: 'info', url: cfg.url, message: `Safe mode also blocked ${thirdPartyBlocked} write request(s) to other sites (analytics, browser background calls...).` });
    } finally {
      await browser.close().catch(() => {});
      await proxy?.close().catch(() => {});
    }
  }
  return { otp };
}

export async function collectLinks(page: Page): Promise<Array<{ href: string; text: string }>> {
  return page.$$eval('a[href]', as => as.map(a => ({ href: (a as HTMLAnchorElement).href, text: [(a as HTMLElement).innerText, a.getAttribute('aria-label'), a.getAttribute('title')].filter(Boolean).join(' ').slice(0, 200) }))
    .filter(l => l.href.startsWith('http')));
}


/** Fills forms and clicks buttons chosen by the planner (AI if configured, heuristics otherwise). */
async function interact(page: Page, cfg: RunConfig, result: RunResult, notes = '') {
  const startUrl = page.url();
  const actions = await pickActions(page, cfg.maxActionsPerPage ?? 5, notes, undefined, { readOnly: !cfg.aggressive });
  for (const a of actions) {
    try {
      if (page.url() !== startUrl) await page.goto(startUrl, { waitUntil: 'networkidle' });
      // Re-tag the live page, require exactly one match, and re-check safety on the element we're about to touch.
      const live = await verifyLive(page, a.selector!, a.label, { readOnly: !cfg.aggressive && a.action === 'click' });
      if (!live) continue;
      const loc = page.locator(a.selector!);
      if (a.action === 'fill') await loc.fill(a.value ?? '', { timeout: 3000 });
      else await loc.click({ timeout: 3000 });
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      result.steps.push({ ...a, url: startUrl } as Step);
    } catch { /* element not actionable; skip */ }
  }
}

/** Clean a Playwright navigation error for people: no terminal colour codes or internal call log. */
export function navMessage(e: any): string {
  const raw = String(e?.message ?? e).replace(/\u001b\[[0-9;]*m/g, '').split(/\n\s*Call log:/)[0].replace(/^page\.goto:\s*/, '').trim();
  if (/ERR_TOO_MANY_REDIRECTS/.test(raw)) return 'Redirect loop: the page keeps redirecting and never loads (ERR_TOO_MANY_REDIRECTS).';
  if (/Timeout \d+ms exceeded/i.test(raw)) return 'The page did not finish loading within 20 seconds.';
  return 'Navigation failed: ' + raw.slice(0, 300);
}
