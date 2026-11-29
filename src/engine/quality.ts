/**
 * Phase 11: quality checks (passive: GET requests only, no verified domain needed).
 *   performance: LCP, CLS, TTFB, load time per page (Google's "good / needs improvement / poor" thresholds)
 *   seo:         title, meta description, h1, canonical, noindex, duplicates across pages; robots.txt + sitemap once per site
 *   content:     broken characters (mojibake, �), template placeholders ({{x}}, undefined, NaN, [object Object]),
 *                placeholder text (lorem ipsum, TODO), doubled words
 *   security:    missing security headers, mixed content, exposed files (.env, .git), outdated JS libraries
 * NOT YET TESTED (Phase 11 was built without its test step on request).
 * Limits: INP needs real user interactions, so it isn't measured; no dictionary spell-check (only clear patterns).
 */
import type { Page, Response } from 'playwright-core';
import type { Finding } from './types.js';

export const QUALITY_LIMITS = { textChars: 200_000, perTypePerPage: 5 };
type Sev = Finding['severity'];
const f = (type: Finding['type'], severity: Sev, url: string, message: string): Finding => ({ type, severity, url, message });

// ---------- performance ----------
const PERF = `() => new Promise(done => {
  const nav = performance.getEntriesByType('navigation')[0] || {};
  let lcp = 0, cls = 0;
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) lcp = Math.max(lcp, e.startTime); }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch (e) {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) cls += e.value; }).observe({ type: 'layout-shift', buffered: true }); } catch (e) {}
  setTimeout(() => done({ ttfb: Math.round(nav.responseStart || 0), load: Math.round(nav.loadEventEnd || nav.domContentLoadedEventEnd || 0), lcp: Math.round(lcp), cls: Math.round(cls * 1000) / 1000,
    bytes: performance.getEntriesByType('resource').reduce((a, r) => a + (r.transferSize || 0), 0) + (nav.transferSize || 0) }), 1500);
})`;
export interface PerfSample { url: string; ttfb: number; load: number; lcp: number; cls: number; bytes: number }
export async function checkPerformance(page: Page): Promise<{ sample?: PerfSample; findings: Finding[] }> {
  const url = page.url(); const m: any = await page.evaluate(`(${PERF})()`).catch(() => null);
  if (!m) return { findings: [] };
  const out: Finding[] = [];
  const grade = (name: string, v: number, good: number, poor: number, unit: string) => {
    if (v > poor) out.push(f('performance', 'major', url, `${name} is ${v}${unit} (poor: over ${poor}${unit}).`));
    else if (v > good) out.push(f('performance', 'minor', url, `${name} is ${v}${unit} (needs improvement: over ${good}${unit}).`));
  };
  if (m.lcp) grade('Largest Contentful Paint', m.lcp, 2500, 4000, ' ms');
  grade('Cumulative Layout Shift', m.cls, 0.1, 0.25, '');
  if (m.ttfb) grade('Time to first byte', m.ttfb, 800, 1800, ' ms');
  if (m.bytes > 5_000_000) out.push(f('performance', 'minor', url, `The page downloads ${(m.bytes / 1048576).toFixed(1)} MB.`));
  return { sample: { url, ...m }, findings: out };
}
/** Compares with the previous run's numbers for the same page: flags pages that got clearly slower. */
export function perfRegressions(now: PerfSample[], before: PerfSample[]): Finding[] {
  const prev = new Map(before.map(s => [s.url, s])); const out: Finding[] = [];
  for (const s of now) { const p = prev.get(s.url); if (!p) continue;
    if (p.lcp && s.lcp > 1000 && s.lcp > p.lcp * 1.5) out.push(f('performance', 'minor', s.url, `Slower than the last run: Largest Contentful Paint ${p.lcp} ms → ${s.lcp} ms.`));
    if (s.cls > 0.1 && s.cls > p.cls + 0.1) out.push(f('performance', 'minor', s.url, `More layout shift than the last run: ${p.cls} → ${s.cls}.`)); }
  return out;
}

// ---------- SEO ----------
const SEO = `() => ({ title: document.title || '', desc: document.querySelector('meta[name=description]')?.getAttribute('content') || '',
  h1: document.querySelectorAll('h1').length, canonical: document.querySelector('link[rel=canonical]')?.getAttribute('href') || '',
  robots: document.querySelector('meta[name=robots]')?.getAttribute('content') || '', lang: document.documentElement.getAttribute('lang') || '' })`;
export async function checkSeo(page: Page, resp: Response | null | undefined, seen: { titles: Map<string, string>; descs: Map<string, string> }): Promise<Finding[]> {
  const url = page.url(); const m: any = await page.evaluate(`(${SEO})()`).catch(() => null); if (!m) return [];
  const out: Finding[] = [];
  const title = m.title.trim(), desc = m.desc.trim();
  if (!title) out.push(f('seo', 'major', url, 'The page has no <title>.'));
  else if (title.length > 65) out.push(f('seo', 'minor', url, `The title is ${title.length} characters; search results cut it after about 60.`));
  if (!desc) out.push(f('seo', 'minor', url, 'The page has no meta description.'));
  else if (desc.length > 170) out.push(f('seo', 'info', url, `The meta description is ${desc.length} characters; search results cut it after about 160.`));
  if (m.h1 === 0) out.push(f('seo', 'minor', url, 'The page has no <h1> heading.'));
  if (m.h1 > 1) out.push(f('seo', 'info', url, `The page has ${m.h1} <h1> headings; one is clearer.`));
  if (m.canonical) { try { const c = new URL(m.canonical, url); if (c.origin !== new URL(url).origin) out.push(f('seo', 'minor', url, `The canonical link points to another site (${c.origin}).`)); } catch { out.push(f('seo', 'minor', url, 'The canonical link is not a valid address.')); } }
  const noindex = /noindex/i.test(m.robots) || /noindex/i.test(resp?.headers()['x-robots-tag'] ?? '');
  if (noindex) out.push(f('seo', 'major', url, 'The page tells search engines not to index it (noindex).'));
  if (title) { const o = seen.titles.get(title); if (o && o !== url) out.push(f('seo', 'minor', url, `Same title as ${pathOf(o)}: "${title.slice(0, 80)}".`)); else seen.titles.set(title, url); }
  if (desc) { const o = seen.descs.get(desc); if (o && o !== url) out.push(f('seo', 'info', url, `Same meta description as ${pathOf(o)}.`)); else seen.descs.set(desc, url); }
  return out;
}
const pathOf = (u: string) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
/** Same-origin GET through the page (so it goes through the run's guard and safe mode). */
const get = (page: Page, path: string) => page.evaluate(async p => { try { const r = await fetch(p, { redirect: 'manual', credentials: 'omit', cache: 'no-store' }); const t = r.ok ? (await r.text()).slice(0, 20000) : ''; return { status: r.status, type: r.headers.get('content-type') || '', text: t }; } catch { return { status: 0, type: '', text: '' }; } }, path).catch(() => ({ status: 0, type: '', text: '' }));
export async function checkSiteSeo(page: Page): Promise<Finding[]> {
  const url = new URL(page.url()).origin + '/'; const out: Finding[] = [];
  const robots = await get(page, '/robots.txt');
  if (robots.status !== 200) out.push(f('seo', 'info', url, 'No robots.txt found.'));
  else if (/^\s*disallow:\s*\/\s*$/im.test(robots.text) && /user-agent:\s*\*/i.test(robots.text)) out.push(f('seo', 'major', url, 'robots.txt blocks all search engines from the whole site (Disallow: /).'));
  const sm = /^\s*sitemap:\s*(\S+)/im.exec(robots.text)?.[1];
  let smPath = '/sitemap.xml'; try { if (sm) { const u = new URL(sm, url); if (u.origin === new URL(url).origin) smPath = u.pathname + u.search; } } catch {}
  const sitemap = await get(page, smPath);
  if (sitemap.status !== 200 || !/<(urlset|sitemapindex)/i.test(sitemap.text)) out.push(f('seo', 'minor', url, `No valid sitemap found at ${smPath}.`));
  return out;
}

// ---------- content ----------
const TEXT = `() => (document.body ? document.body.innerText : '').slice(0, ${QUALITY_LIMITS.textChars})`;
const CONTENT: Array<[RegExp, Sev, string]> = [
  [/Ã[\u0080-¿]|â€[™œ"˜”]|Â[ -¿]/, 'minor', 'Broken characters (wrong text encoding)'],
  [/�/, 'minor', 'Broken characters (�)'],
  [/\{\{\s*[\w.]+\s*\}\}|\$\{\s*\w+\s*\}|%\{\w+\}|\[\[\w+\]\]/, 'major', 'A template placeholder is shown to visitors'],
  [/\bundefined\b|\bNaN\b|\[object Object\]|\bnull\s(?:items?|results?|₹|\$)/, 'major', 'A programming value is shown to visitors'],
  [/lorem ipsum|dolor sit amet/i, 'minor', 'Placeholder text (lorem ipsum)'],
  [/\b(TODO|FIXME|XXX)\b[:\s]/, 'minor', 'A developer note (TODO/FIXME) is visible'],
  [/\b(\w{3,})\s+\1\b/i, 'info', 'A doubled word'],
];
export async function checkContent(page: Page): Promise<Finding[]> {
  const url = page.url(); const text = String((await page.evaluate(`(${TEXT})()`).catch(() => '')) ?? '');
  const out: Finding[] = [];
  for (const [re, sev, what] of CONTENT) { const m = re.exec(text); if (m) { const i = Math.max(0, m.index - 30); out.push(f('content', sev, url, `${what}: "…${text.slice(i, m.index + m[0].length + 30).replace(/\s+/g, ' ').trim()}…"`)); } }
  return out;
}

// ---------- security basics ----------
export function checkHeaders(url: string, h: Record<string, string>): Finding[] {
  const out: Finding[] = []; const https = url.startsWith('https:');
  const csp = h['content-security-policy'] ?? '';
  if (!csp) out.push(f('security', 'minor', url, 'No Content-Security-Policy header (limits the damage of injected scripts).'));
  if (https && !h['strict-transport-security']) out.push(f('security', 'minor', url, 'No Strict-Transport-Security header (browsers may still try plain http).'));
  if ((h['x-content-type-options'] ?? '').toLowerCase() !== 'nosniff') out.push(f('security', 'info', url, 'No "X-Content-Type-Options: nosniff" header.'));
  if (!/frame-ancestors/i.test(csp) && !h['x-frame-options']) out.push(f('security', 'minor', url, 'The page can be framed by other sites (no X-Frame-Options or frame-ancestors): clickjacking risk.'));
  if (!h['referrer-policy']) out.push(f('security', 'info', url, 'No Referrer-Policy header.'));
  if (/^(Apache|nginx|Microsoft-IIS|PHP)\/\d/i.test(h['server'] ?? '') || h['x-powered-by']) out.push(f('security', 'info', url, `The server reveals its software version (${(h['server'] || h['x-powered-by']).slice(0, 60)}).`));
  return out;
}
export function checkMixedContent(pageUrl: string, requestUrls: string[]): Finding[] {
  if (!pageUrl.startsWith('https:')) return [];
  const bad = [...new Set(requestUrls.filter(u => u.startsWith('http:')))];
  return bad.length ? [f('security', 'major', pageUrl, `This https page loads ${bad.length} file(s) over plain http (mixed content), e.g. ${bad[0].slice(0, 120)}`)] : [];
}
const EXPOSED: Array<[string, RegExp, string]> = [
  ['/.env', /^\s*[A-Z][A-Z0-9_]{2,}\s*=.+/m, 'an .env file (passwords and keys)'],
  ['/.git/HEAD', /^ref: refs\//, 'the .git folder (the full source code and history)'],
  ['/.git/config', /\[core\]/, 'the .git folder (the full source code and history)'],
  ['/.DS_Store', /Bud1/, 'a .DS_Store file (lists folder contents)'],
  ['/wp-config.php.bak', /DB_PASSWORD/, 'a WordPress config backup (database password)'],
  ['/.htpasswd', /^[\w.-]+:\$?[\w./$]+/m, 'an .htpasswd file (password hashes)'],
];
/** Response headers of the current page (same-origin GET from the page, through the run's guard). */
export async function pageHeaders(page: Page): Promise<Record<string, string>> {
  return page.evaluate(async () => { try { const r = await fetch(location.href, { credentials: 'omit', cache: 'no-store' }); const o: Record<string, string> = {}; r.headers.forEach((v, k) => { o[k] = v; }); return o; } catch { return {}; } }).catch(() => ({}));
}
export async function resourceUrls(page: Page): Promise<string[]> { return page.evaluate(() => performance.getEntriesByType('resource').slice(0, 500).map(r => r.name)).catch(() => []); }
/** Round 31: open redirect. Same-site links whose query carries a URL/path (url=, next=, redirect=...) are re-requested with an
 * outside address (GET, no redirects followed); a Location pointing outside the site is reported. At most 5 probes per run. */
const REDIR_PARAM = /^(url|next|redirect|redirect_?uri|redirect_?url|return|return_?to|returnurl|to|dest|destination|goto|continue|target|r|u)$/i;
export async function checkOpenRedirects(page: Page, seen: Set<string>, fetcher: (url: string) => Promise<globalThis.Response>): Promise<Finding[]> {
  const out: Finding[] = []; const origin = new URL(page.url()).origin;
  const hrefs: string[] = await page.evaluate(() => [...document.querySelectorAll('a[href]')].slice(0, 500).map(a => (a as HTMLAnchorElement).href)).catch(() => []);
  for (const h of hrefs) {
    if (seen.size >= 5) break; let u: URL; try { u = new URL(h); } catch { continue; }
    if (u.origin !== origin) continue;
    for (const [k] of u.searchParams) { if (!REDIR_PARAM.test(k)) continue; const key = u.pathname + '?' + k; if (seen.has(key)) continue; seen.add(key);
      const probe = new URL(u.href); probe.searchParams.set(k, 'https://testpilot-redirect-probe.example/');
      const res = await fetcher(probe.href).catch(() => null); const loc = res?.headers.get('location') ?? '';
      if (res && res.status >= 300 && res.status < 400 && /^(https?:)?\/\/testpilot-redirect-probe\.example/i.test(loc))
        out.push({ type: 'security', severity: 'major', url: probe.href, message: `Open redirect: ${u.pathname} sends visitors to any website given in "${k}" (phishing links can look like they come from this site).` });
    }
  }
  return out;
}
/** Round 31: login/session cookies must be HttpOnly (and Secure on https); each cookie reported once per run. */
const SESSIONISH = /sess|^sid$|auth|token|jwt|login|remember/i;
export async function checkCookies(page: Page, seen: Set<string>): Promise<Finding[]> {
  const out: Finding[] = []; const url = page.url(); const https = url.startsWith('https:');
  for (const c of (await page.context().cookies(url).catch(() => [])).slice(0, 50)) {
    if (!SESSIONISH.test(c.name) || seen.has(c.name)) continue; seen.add(c.name);
    const miss = [!c.httpOnly && 'HttpOnly', https && !c.secure && 'Secure'].filter(Boolean);
    if (miss.length) out.push({ type: 'security', severity: 'major', url, message: `The login/session cookie "${c.name.slice(0, 60)}" is missing ${miss.join(' and ')}${!c.httpOnly ? ' (scripts on the page, e.g. injected ones, can steal it)' : ''}.` });
  }
  return out;
}
export async function checkExposedFiles(page: Page): Promise<Finding[]> {
  const origin = new URL(page.url()).origin; const out: Finding[] = []; const reported = new Set<string>();
  for (const [p, sig, what] of EXPOSED) {
    if (reported.has(what)) continue;
    const r = await get(page, p);
    if (r.status === 200 && sig.test(r.text) && !/text\/html/i.test(r.type)) { reported.add(what); out.push(f('security', 'critical', origin + p, `Anyone can download ${what} at ${p}. Remove it from the web server now.`)); }
  }
  return out;
}
/** Known-vulnerable versions of common libraries (built-in list; it does NOT update itself). */
const LIBS = `() => { const v = []; const w = window;
  try { if (w.jQuery && w.jQuery.fn) v.push(['jQuery', String(w.jQuery.fn.jquery)]); } catch (e) {}
  try { if (w.angular && w.angular.version) v.push(['AngularJS', String(w.angular.version.full)]); } catch (e) {}
  try { if (w._ && w._.VERSION) v.push(['lodash', String(w._.VERSION)]); } catch (e) {}
  try { if (w.moment && w.moment.version) v.push(['moment', String(w.moment.version)]); } catch (e) {}
  try { if (w.bootstrap && w.bootstrap.Tooltip && w.bootstrap.Tooltip.VERSION) v.push(['Bootstrap', String(w.bootstrap.Tooltip.VERSION)]); else if (w.jQuery && w.jQuery.fn && w.jQuery.fn.tooltip && w.jQuery.fn.tooltip.Constructor) v.push(['Bootstrap', String(w.jQuery.fn.tooltip.Constructor.VERSION)]); } catch (e) {}
  try { if (w.Handlebars && w.Handlebars.VERSION) v.push(['Handlebars', String(w.Handlebars.VERSION)]); } catch (e) {}
  return v.slice(0, 10); }`;
const VULN: Record<string, Array<[string, string]>> = {   // [fixed in version, what]
  jQuery: [['3.5.0', 'XSS in HTML handling (CVE-2020-11022/11023)'], ['3.4.0', 'prototype pollution (CVE-2019-11358)']],
  AngularJS: [['999', 'AngularJS reached end of life in 2021 and gets no security fixes']],
  lodash: [['4.17.21', 'command injection / prototype pollution (CVE-2021-23337, CVE-2020-8203)']],
  moment: [['2.29.4', 'ReDoS in date parsing (CVE-2022-31129)']],
  Bootstrap: [['3.4.1', 'XSS in tooltip/popover data attributes (CVE-2019-8331)']],
  Handlebars: [['4.7.7', 'remote code execution in templates (CVE-2021-23369)']],
};
const older = (a: string, b: string) => { const x = a.split(/[.-]/).map(n => parseInt(n, 10) || 0), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0); } return false; };
export async function checkLibraries(page: Page): Promise<Finding[]> {
  const url = page.url(); const libs = (await page.evaluate(`(${LIBS})()`).catch(() => [])) as Array<[string, string]>;
  const out: Finding[] = [];
  for (const [name, ver] of libs) { if (!/^\d+(\.\d+){0,3}/.test(ver)) continue;
    const hit = (VULN[name] ?? []).find(([fixed]) => older(ver, fixed));
    if (hit) out.push(f('security', 'major', url, `${name} ${ver.slice(0, 20)} has known security problems: ${hit[1]}${hit[0] !== '999' ? `. Update to ${hit[0]} or later` : ''}.`)); }
  return out;
}
