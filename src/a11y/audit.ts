/**
 * Phase 7 step 1: WCAG checks with axe-core.
 *  - axe is bundled (exact version + sha256 checked when first loaded), never fetched at runtime.
 *  - On Chromium it runs in an ISOLATED world (CDP): the page shares the DOM but not JS globals/prototypes, so a hostile page
 *    can't replace axe, monkey-patch Array/Element methods it uses, or fake results. Other engines: main world, marked.
 *  - Read-only. Time-limited: a page that hangs or breaks axe gives an "audit incomplete" finding, never a silent pass.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { Finding } from '../engine/types.js';

export const AXE_VERSION = '4.14.1';
export const AXE_SHA256 = '29348999450cdf2849a8e70b7912fc2da85a849da39c0d0d5394f51d4a9ed95c';
let axeSource: string | undefined;
export function axeScript(): string {
  if (axeSource) return axeSource;
  const require = createRequire(import.meta.url);
  const pkg = require('axe-core/package.json');
  const src = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
  const sha = createHash('sha256').update(src).digest('hex');
  if (pkg.version !== AXE_VERSION || sha !== AXE_SHA256) throw new Error(`axe-core integrity check failed (version ${pkg.version}, sha256 ${sha})`);
  return (axeSource = src);
}

export interface A11yConfig { level?: 'A' | 'AA'; ignoreRules?: string[]; ignoreSelectors?: string[]; }
export const A11Y_LIMITS = { examples: 5, rules: 100, timeoutMs: 20_000, html: 200 };
const TAGS = { A: ['wcag2a', 'wcag21a', 'wcag22a'], AA: ['wcag2a', 'wcag21a', 'wcag22a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] };

/** Validates config from users: rule ids from axe's own list only; selectors short, no braces/semicolons. */
export function cleanA11yConfig(c: unknown): Required<A11yConfig> {
  const x = (c && typeof c === 'object' ? c : {}) as any;
  const level = x.level === 'A' ? 'A' : 'AA';
  const ignoreRules = Array.isArray(x.ignoreRules) ? [...new Set(x.ignoreRules.filter((r: unknown) => typeof r === 'string' && /^[a-z0-9-]{2,50}$/.test(r)))].slice(0, 50) as string[] : [];
  const ignoreSelectors = Array.isArray(x.ignoreSelectors) ? x.ignoreSelectors.filter((s: unknown) => typeof s === 'string' && s.length <= 200 && !/[{};]/.test(s)).slice(0, 30) : [];
  return { level, ignoreRules, ignoreSelectors };
}

interface AxeOut { ok: true; violations: Array<{ id: string; impact: string | null; help: string; helpUrl: string; tags: string[]; nodes: Array<{ target: unknown[]; html: string }> }> }

function runExpression(cfg: Required<A11yConfig>) {
  const opts = { iframes: false, runOnly: { type: 'tag', values: TAGS[cfg.level] }, rules: Object.fromEntries(cfg.ignoreRules.map(r => [r, { enabled: false }])), resultTypes: ['violations'], reporter: 'v1' };
  const ctx = cfg.ignoreSelectors.length ? JSON.stringify({ include: [['html']], exclude: cfg.ignoreSelectors.map(s => [s]) }) : 'document';
  return `(async () => {
    ${axeScript()}
    const r = await axe.run(${ctx}, ${JSON.stringify(opts)});
    return { ok: true, violations: r.violations.map(v => ({ id: v.id, impact: v.impact, help: v.help, helpUrl: v.helpUrl, tags: v.tags,
      nodes: v.nodes.slice(0, ${A11Y_LIMITS.examples}).map(n => ({ target: n.target, html: String(n.html).slice(0, ${A11Y_LIMITS.html}) })), count: v.nodes.length })) };
  })()`;
}

export const FRAME_LIMIT = 10;

/** Runs axe in an isolated world of EVERY same-process frame (round 23: iframes were skipped). Frames it can't reach
 *  (cross-origin frames in another process, or beyond FRAME_LIMIT) are reported, so unknown never looks like a pass.
 *  Also counts closed shadow roots (invisible to axe and to the keyboard walk). */
async function auditFrames(page: Page, expr: string, deadline: number, holder: { cdp?: any }) {
  const browserName = page.context().browser()?.browserType().name();
  if (browserName !== 'chromium') {
    const value = await page.evaluate(expr);
    return { isolated: false, results: [{ frameUrl: page.url(), main: true, value }], unaudited: page.frames().length - 1, closedShadow: 0 };
  }
  const cdp = holder.cdp = await page.context().newCDPSession(page);
  const tree = (await cdp.send('Page.getFrameTree')).frameTree;
  const frames: Array<{ id: string; url: string; main: boolean }> = [];
  const walk = (n: any, main: boolean) => { frames.push({ id: n.frame.id, url: n.frame.url + (n.frame.urlFragment ?? ''), main }); for (const c of n.childFrames ?? []) walk(c, false); };
  walk(tree, true);
  const reachable = frames.slice(0, FRAME_LIMIT);
  let unaudited = Math.max(0, page.frames().length - frames.length) + (frames.length - reachable.length);   // other-process frames + over the limit
  const results: Array<{ frameUrl: string; main: boolean; value: any }> = [];
  for (const f of reachable) {
    if (Date.now() > deadline) { unaudited++; continue; }
    try {
      const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: f.id, worldName: 'testpilot-a11y', grantUniveralAccess: false });
      const r = await cdp.send('Runtime.evaluate', { expression: expr, contextId: executionContextId, awaitPromise: true, returnByValue: true, timeout: Math.max(1000, deadline - Date.now()) });
      if (r.exceptionDetails || r.result?.value?.ok !== true) { if (f.main) throw new Error(String(r.exceptionDetails?.exception?.description ?? r.exceptionDetails?.text ?? 'bad result').slice(0, 200)); unaudited++; continue; }
      results.push({ frameUrl: f.url, main: f.main, value: r.result.value });
    } catch (e) { if (f.main) throw e; unaudited++; }
  }
  let closedShadow = 0;
  try {
    const doc = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const stack: any[] = [doc.root]; let seen = 0;
    while (stack.length && seen++ < 200_000) { const n = stack.pop()!; for (const r of n.shadowRoots ?? []) { if (r.shadowRootType === 'closed') closedShadow++; stack.push(r); } for (const c of n.children ?? []) stack.push(c); if (n.contentDocument) stack.push(n.contentDocument); }
  } catch { /* counting is best effort */ }
  return { isolated: true, results, unaudited, closedShadow };
}

/** Audits the page as it is now. `tag` (e.g. "[pixel-8-portrait] ") prefixes messages for devices/engines. */
export async function auditPage(page: Page, config: unknown, tag = ''): Promise<Finding[]> {
  const cfg = cleanA11yConfig(config); const url = page.url();
  const incomplete = (why: string, reason: string): Finding => ({ type: 'a11y', severity: 'minor', url, message: `${tag}[audit-incomplete] Accessibility audit incomplete: ${why}. Results are unknown.`, evidence: { rule: 'audit-incomplete', reason: reason.slice(0, 200) } });
  const deadline = Date.now() + A11Y_LIMITS.timeoutMs; const holder: { cdp?: any } = {};
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>(r => { timer = setTimeout(() => r('timeout'), A11Y_LIMITS.timeoutMs + 2000); });
  let res: any;
  try { res = await Promise.race([auditFrames(page, runExpression(cfg), deadline, holder), timeout]); }
  catch (e: any) { res = { error: e.message }; }
  finally { clearTimeout(timer); holder.cdp?.detach().catch(() => {}); }   // always closed, even if an evaluate is stuck
  if (res === 'timeout' || res?.error || !Array.isArray(res?.results) || !res.results.some((x: any) => x.main))
    return [incomplete(res === 'timeout' ? 'the page did not respond in time' : 'the audit could not run on this page', res === 'timeout' ? 'timeout' : String(res?.error ?? 'bad result'))];
  const out: Finding[] = [];
  for (const fr of res.results as Array<{ frameUrl: string; main: boolean; value: AxeOut }>) {
    const where = fr.main ? '' : ' (inside an embedded frame)';
    for (const v of fr.value.violations.slice(0, A11Y_LIMITS.rules) as any[]) {
      const wcag = (v.tags as string[]).filter(t => /^wcag\d+a{1,2}$|^wcag\d{3,4}$/.test(t));
      out.push({ type: 'a11y', severity: (v.impact === 'critical' || v.impact === 'serious' ? 'major' : 'minor'), url,
        message: `${tag}[${v.id}] ${String(v.help).slice(0, 200)}${where} (${v.count} element${v.count === 1 ? '' : 's'})`,
        evidence: { rule: v.id, impact: v.impact, wcag, helpUrl: (u => /^https:\/\/dequeuniversity\.com\/rules\/axe\/[0-9.]{1,10}\/[a-z0-9-]{1,60}$/.test(u) ? u : undefined)(String(v.helpUrl).split('?')[0]),   // no query: redaction would mangle it, and it isn't needed
          examples: v.nodes.map((n: any) => ({ target: JSON.stringify(n.target).slice(0, 200), html: n.html })), isolated: res.isolated, ...(fr.main ? {} : { frame: String(fr.frameUrl).slice(0, 300) }) } });
    }
  }
  if (res.unaudited > 0) out.push(incomplete(`${res.unaudited} embedded frame(s) could not be audited (cross-origin, too many, or not responding)`, 'frames'));
  if (res.closedShadow > 0) out.push({ type: 'a11y', severity: 'minor', url, message: `${tag}[shadow-not-audited] ${res.closedShadow} closed shadow root(s): their content can't be audited (axe and the keyboard check can't see inside).`, evidence: { rule: 'shadow-not-audited' } });
  return out;
}
