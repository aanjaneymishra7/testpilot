/**
 * Phase 10 step 2: record a test by clicking.
 * A real browser session per user, shown in the dashboard as screenshots; clicks on the screenshot become plan steps.
 *  - Same protections as a run: egress proxy + URL guard (no private/metadata addresses), ALWAYS safe mode (no writes,
 *    no WebSockets, no workers), the project's origin only (other sites are not opened).
 *  - Dangerous controls (pay, delete, log out, non-GET form submits) are refused, like in a run.
 *  - Typed passwords are never stored: recorded as {{password}}. Field values are never used as labels.
 *  - Bounded: sessions per org and per server, idle and total time limits, actions per session.
 * Runs Chrome in the WEB process: off in production unless TP_RECORDER=1 (see RUNNING.md).
 */
import { randomUUID } from 'node:crypto';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { launchBrowser } from '../engine/browser.js';
import { installGuard } from '../engine/explorer.js';
import { startEgressProxy } from '../net/egressProxy.js';
import { makeGuard, type GuardOptions } from '../net/guard.js';
import { isDangerous, safeModeVerdict, untrustedLabel } from '../engine/safety.js';

export const RECORDER_LIMITS = { perOrg: 2, perServer: Number(process.env.TP_RECORDER_MAX ?? 4), idleMs: 5 * 60_000, maxMs: 20 * 60_000, actions: 400, steps: 50, width: 1280, height: 800 };
export type Step = { action: 'goto' | 'click' | 'type' | 'select' | 'check'; url?: string; target?: string; value?: string; expect?: string };
export type Action = { kind: 'click'; x: number; y: number } | { kind: 'type'; text: string; secret?: boolean } | { kind: 'select'; option: string }
  | { kind: 'check'; text: string } | { kind: 'goto'; path: string } | { kind: 'scroll'; dy: number } | { kind: 'undo' } | { kind: 'back' };

interface Field { label: string; kind: 'text' | 'password' | 'select'; options?: string[] }
interface Session { id: string; orgId: string; userId: string; projectId: string; site: URL; browser: Browser; context: BrowserContext; page: Page; close: () => Promise<void>;
  steps: Step[]; field?: Field; started: number; last: number; actions: number; busy: boolean; blocked: number; }
export class RecorderError extends Error { constructor(readonly code: string, readonly status: number, message: string) { super(message); } }

// Describes the element at (x, y) WITHOUT field values (they may be secrets); marks it for the next action.
const DESCRIBE = `([x, y]) => {
  document.querySelectorAll('[data-tp-rec]').forEach(e => e.removeAttribute('data-tp-rec'));
  let e = document.elementFromPoint(x, y); if (!e) return null;
  const act = e.closest('a[href], button, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], input, select, textarea, summary, label, [onclick]');
  if (!act) return { none: true };
  let el = act; if (el.tagName === 'LABEL' && el.control) el = el.control;
  el.setAttribute('data-tp-rec', '1');
  const tag = el.tagName.toLowerCase(), t = String(el.type || '').toLowerCase();
  const isField = (tag === 'input' && !/^(submit|button|reset|image|checkbox|radio|file|hidden)$/.test(t)) || tag === 'textarea' || tag === 'select';
  const cap = tag === 'input' && /^(submit|button|reset|image)$/.test(t) ? String(el.value || '') : '';
  const txt = isField ? '' : (el.innerText || '');
  const label = (el.labels?.[0]?.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || txt || cap || el.getAttribute('title') || el.getAttribute('name') || '').replace(/\\s+/g, ' ').trim().slice(0, 80);
  const f = el.form || el.closest('form'); const fm = f ? String(f.getAttribute('method') || 'get').toLowerCase() : 'get';
  const submits = !!f && ((tag === 'button' ? (t === '' || t === 'submit') : tag === 'input' && (t === 'submit' || t === 'image')) || (fm !== 'get' && (tag === 'button' || el.hasAttribute('onclick'))));
  const method = submits ? String(el.getAttribute('formmethod') || fm).toLowerCase() : '';
  const action = submits ? String(el.getAttribute('formaction') || f.getAttribute('action') || '') : '';
  const href = tag === 'a' ? String(el.href || '') : '';
  return { tag, type: t, label, isField, href, password: t === 'password', select: tag === 'select', options: tag === 'select' ? [...el.options].slice(0, 50).map(o => o.label.slice(0, 60)) : undefined,
    submits, method, formAction: action ? action + ' ' + method : '', allText: [txt, el.getAttribute('aria-label'), cap, el.getAttribute('title')].filter(Boolean).join('|').slice(0, 200),
    title: el.getAttribute('title') || '', id: el.id || '', name: el.getAttribute('name') || '', className: typeof el.className === 'string' ? el.className.slice(0, 80) : '', role: el.getAttribute('role') || '' };
}`;

const kindWord = (d: any) => d.tag === 'a' || d.role === 'link' ? 'link' : d.role === 'tab' ? 'tab' : d.type === 'checkbox' || d.role === 'checkbox' ? 'checkbox' : 'button';
const quote = (s: string) => untrustedLabel(s, 80).replace(/"/g, "'");

export class Recorder {
  private sessions = new Map<string, Session>();
  private pending: Array<{ orgId: string; userId: string }> = [];
  private timer: NodeJS.Timeout;
  constructor(private o: { guard?: GuardOptions; allowPrivate?: boolean; enabled: boolean }) {
    this.timer = setInterval(() => { void this.sweep(); }, 30_000); this.timer.unref();
  }
  get enabled() { return this.o.enabled; }

  async start(orgId: string, userId: string, projectId: string, url: string) {
    if (!this.o.enabled) throw new RecorderError('recorder_off', 503, 'Recording is switched off on this server (TP_RECORDER=1 turns it on).');
    // limits are checked AND a slot reserved before the first await, so parallel starts can't all pass
    if (this.pending.some(x => x.userId === userId)) throw new RecorderError('busy', 409, 'A recording is already starting.');
    const mine = [...this.sessions.values()].filter(s => s.userId === userId).map(s => s.id);   // one per user: a new one replaces the old
    const all = [...[...this.sessions.values()].filter(s => !mine.includes(s.id)), ...this.pending];
    if (all.filter(s => s.orgId === orgId).length >= RECORDER_LIMITS.perOrg) throw new RecorderError('too_many', 429, `At most ${RECORDER_LIMITS.perOrg} recordings at a time per organisation.`);
    if (all.length >= RECORDER_LIMITS.perServer) throw new RecorderError('busy', 503, 'The recorder is busy. Try again in a few minutes.');
    const slot = { orgId, userId }; this.pending.push(slot);
    try { for (const id of mine) await this.stop(id); return await this.open(orgId, userId, projectId, url); }
    finally { this.pending.splice(this.pending.indexOf(slot), 1); }
  }

  private async open(orgId: string, userId: string, projectId: string, url: string) {
    const site = new URL(url);
    const guardOpts = { allowPrivate: this.o.allowPrivate, ...this.o.guard };
    const check = makeGuard(guardOpts);
    const startBlock = await check(site.href); if (startBlock) throw new RecorderError('blocked', 400, 'This address cannot be opened: ' + startBlock);
    let blocked = 0;
    const proxy = await startEgressProxy(guardOpts, () => { blocked++; }, [site.href], (m, u, h) => safeModeVerdict(m, u, h));
    let browser: Browser | undefined;
    try {
      browser = (await launchBrowser({ args: proxy?.chromeArgs ?? [], proxy: proxy?.proxy })).browser;
      const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: RECORDER_LIMITS.width, height: RECORDER_LIMITS.height }, acceptDownloads: false });
      // other sites are never opened as the page itself; their images/scripts still go through the guard
      const sameSite = async (u: string) => (await check(u)) ?? null;
      await installGuard(context, sameSite, () => { blocked++; }, { allowed: false }, () => { blocked++; });
      const page = await context.newPage();
      page.on('popup', p => { void p.close(); });
      await page.route('**/*', (route, req) => req.isNavigationRequest() && req.frame() === page.mainFrame() && new URL(req.url()).origin !== site.origin ? route.abort('blockedbyclient') : route.fallback());
      await page.goto(site.href, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
      const s: Session = { id: randomUUID(), orgId, userId, projectId, site, browser, context, page, steps: [{ action: 'goto', url: site.pathname + site.search }],
        close: async () => { await browser!.close().catch(() => {}); await proxy?.close().catch(() => {}); }, started: Date.now(), last: Date.now(), actions: 0, busy: false, blocked };
      Object.defineProperty(s, 'blocked', { get: () => blocked });
      this.sessions.set(s.id, s);
      return this.state(s);
    } catch (e: any) { await browser?.close().catch(() => {}); await proxy?.close().catch(() => {}); throw e instanceof RecorderError ? e : new RecorderError('start_failed', 502, 'Could not open the site for recording.'); }
  }

  /** The session, only for the user who started it, in that org. */
  get(id: string, orgId: string, userId: string) {
    const s = this.sessions.get(id);
    if (!s || s.orgId !== orgId || s.userId !== userId) throw new RecorderError('not_found', 404, 'Recording not found (it may have timed out).');
    s.last = Date.now(); return s;
  }

  async frame(s: Session) { return s.page.screenshot({ type: 'jpeg', quality: 70, timeout: 8000 }); }

  state(s: Session, message?: string) {
    let path = '/'; try { const u = new URL(s.page.url()); path = u.origin === s.site.origin ? u.pathname + u.search : path; } catch {}
    return { id: s.id, path, steps: s.steps, field: s.field, message, blockedWrites: s.blocked, limits: { steps: RECORDER_LIMITS.steps } };
  }

  async act(s: Session, a: Action) {
    if (s.busy) throw new RecorderError('busy', 409, 'Still working on the last action.');
    if (++s.actions > RECORDER_LIMITS.actions) throw new RecorderError('too_many', 429, 'This recording has reached its action limit. Save it and start a new one.');
    s.busy = true;
    try { return this.state(s, await this.doAct(s, a)); } finally { s.busy = false; }
  }

  /** Runs DESCRIBE in a CDP isolated world: the page's own JS can't override the DOM getters it uses. Time-limited. */
  private async describe(s: Session, x: number, y: number) {
    try {
      const cdp = (s as any).cdp ??= await s.context.newCDPSession(s.page);
      const { frameTree } = await cdp.send('Page.getFrameTree');
      const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'testpilot-recorder', grantUniveralAccess: false });
      const r: any = await Promise.race([cdp.send('Runtime.evaluate', { expression: `(${DESCRIBE})(${JSON.stringify([x, y])})`, contextId: executionContextId, returnByValue: true, timeout: 4000 }),
        new Promise(res => setTimeout(() => res({ timedOut: true }), 6000))]);
      return r.timedOut || r.exceptionDetails ? null : r.result?.value ?? null;
    } catch { return null; }
  }
  private add(s: Session, st: Step) { if (s.steps.length >= RECORDER_LIMITS.steps) throw new RecorderError('too_many', 400, `A test can have at most ${RECORDER_LIMITS.steps} steps.`); s.steps.push(st); }
  private async settle(p: Page) { await p.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {}); await p.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {}); }

  private async doAct(s: Session, a: Action): Promise<string | undefined> {
    const p = s.page;
    if (a.kind === 'click') {
      const x = Math.round(Number(a.x)), y = Math.round(Number(a.y));
      if (!(x >= 0 && x < RECORDER_LIMITS.width && y >= 0 && y < RECORDER_LIMITS.height)) throw new RecorderError('bad_request', 400, 'Click outside the page.');
      const d: any = await this.describe(s, x, y);
      if (!d || d.none) return 'Nothing clickable there.';
      if (!d.label) return 'This element has no visible name, so a test could not find it again. Add this step by hand.';
      if (d.isField) { s.field = { label: d.label, kind: d.select ? 'select' : d.password ? 'password' : 'text', options: d.options }; await p.focus('[data-tp-rec]').catch(() => {}); return undefined; }
      s.field = undefined;
      if (d.submits && d.method !== 'get') return `Not recorded: "${quote(d.label)}" sends a form that changes data. Recording runs in safe mode.`;
      if (isDangerous(d)) return `Not recorded: "${quote(d.label)}" looks like it pays, deletes, logs out or sends. Tests never click it.`;
      if (d.href) { let o = ''; try { o = new URL(d.href).origin; } catch {} if (o && o !== s.site.origin && /^https?:/.test(d.href)) return `Not recorded: "${quote(d.label)}" goes to another site. Recording stays on ${s.site.origin}.`; }
      const before = p.url();
      this.add(s, { action: 'click', target: `the "${quote(d.label)}" ${kindWord(d)}` });
      const nav = p.waitForEvent('framenavigated', { timeout: 1200 }).catch(() => null);
      await p.mouse.click(x, y).catch(() => {}); await nav; await this.settle(p);
      let left = false; try { left = new URL(p.url()).origin !== s.site.origin; } catch { left = true; }
      if (left) { s.steps.pop(); await p.goto(before, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {}); return 'Not recorded: that went to another site. Recording stays on ' + s.site.origin + '.'; }
      return undefined;
    }
    if (a.kind === 'type' || a.kind === 'select') {
      const f = s.field; if (!f) return 'Click a field on the page first.';
      if (a.kind === 'type') {
        const text = String(a.text ?? '').slice(0, 500);
        const secret = f.kind === 'password' || !!a.secret;
        await p.fill('[data-tp-rec]', text, { timeout: 5000 }).catch(() => {});
        this.add(s, { action: 'type', target: `the "${quote(f.label)}" field`, value: secret ? '{{password}}' : text });
      } else {
        const opt = String(a.option ?? '').slice(0, 100);
        if (!f.options?.includes(opt)) return 'Choose one of the options.';
        await p.selectOption('[data-tp-rec]', { label: opt }, { timeout: 5000 }).catch(() => {});
        this.add(s, { action: 'select', target: `the "${quote(f.label)}" field`, value: opt });
      }
      s.field = undefined; await this.settle(p); return undefined;
    }
    if (a.kind === 'check') {
      const text = String(a.text ?? '').replace(/"/g, "'").trim().slice(0, 200); if (text.length < 1) return 'Write the text to check for.';
      const body = await Promise.race([p.evaluate(() => document.body?.innerText ?? '').catch(() => ''), new Promise<string>(res => setTimeout(() => res(''), 5000))]);
      if (!body.toLowerCase().includes(text.toLowerCase())) return `"${text}" is not on the page right now, so it was not added.`;
      this.add(s, { action: 'check', expect: `the page shows "${text}"` }); return undefined;
    }
    if (a.kind === 'goto') {
      let u: URL; try { u = new URL(String(a.path ?? ''), s.site); } catch { return 'Not a valid address.'; }
      if (u.origin !== s.site.origin) return `Recording stays on ${s.site.origin}.`;
      this.add(s, { action: 'goto', url: u.pathname + u.search });
      await p.goto(u.href, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {}); await this.settle(p); return undefined;
    }
    if (a.kind === 'scroll') { await Promise.race([p.mouse.wheel(0, Math.max(-2000, Math.min(2000, Number(a.dy) || 0))).catch(() => {}), p.waitForTimeout(3000)]); await p.waitForTimeout(250); return undefined; }
    if (a.kind === 'back') { await p.goBack({ timeout: 8000 }).catch(() => {}); const bu = new URL(p.url()); this.add(s, { action: 'goto', url: bu.origin === s.site.origin ? bu.pathname + bu.search : '/' }); return undefined; }
    if (a.kind === 'undo') { if (s.steps.length > 1) s.steps.pop(); return undefined; }
    throw new RecorderError('bad_request', 400, 'Unknown action.');
  }

  async stop(id: string) { const s = this.sessions.get(id); if (!s) return; this.sessions.delete(id); await s.close(); }
  private async sweep(now = Date.now()) { for (const s of [...this.sessions.values()]) if (now - s.last > RECORDER_LIMITS.idleMs || now - s.started > RECORDER_LIMITS.maxMs) await this.stop(s.id); }
  async close() { clearInterval(this.timer); for (const id of [...this.sessions.keys()]) await this.stop(id); }
  get count() { return this.sessions.size; }
}
