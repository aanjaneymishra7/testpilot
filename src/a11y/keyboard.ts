/**
 * Phase 7 step 2: keyboard + motion checks axe can't do. Only Tab / Shift+Tab are pressed (never Enter/Space: nothing is
 * submitted or activated). Reads happen in an isolated world on Chromium (one per check, reused between Tab presses).
 *  - every visible interactive element is reachable with Tab
 *  - no keyboard trap (focus stuck, or a cycle that can't get out)
 *  - focus is visible (outline / shadow / border / background differs from the unfocused look)
 *  - focus order: positive tabindex; focus jumping back up the page
 *  - prefers-reduced-motion: no endless / long animations keep running when the user asked for less motion
 */
import type { Page } from 'playwright-core';
import type { Finding } from '../engine/types.js';

export const KEY_LIMITS = { tabs: 150, examples: 5, timeoutMs: 25_000, jumpPx: 400 };
/** Any page call can hang on a frozen page: never wait on it longer than ms. */
const within = <T>(p: Promise<T>, ms: number, fallback: T) => { let t: NodeJS.Timeout; return Promise.race([p.catch(() => fallback), new Promise<T>(r => { t = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(t)); };

/** One JS world for several evaluations: isolated (CDP) on Chromium, the page's own world elsewhere. */
async function world(page: Page) {
  if (page.context().browser()?.browserType().name() !== 'chromium')
    return { isolated: false, run: (expr: string) => page.evaluate(expr), close: async () => {} };
  const cdp = await page.context().newCDPSession(page);
  const tree = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'testpilot-keyboard' });
  return { isolated: true, close: () => cdp.detach().catch(() => {}),
    run: async (expr: string) => { const r = await cdp.send('Runtime.evaluate', { expression: expr, contextId: executionContextId, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(String(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 200)); return r.result.value; } };
}

// Runs inside the (isolated) world. Elements are remembered in a world-global array; the page can't see or change it.
const SETUP = `(() => {
  const sel = e => { const t = e.tagName.toLowerCase(); const id = e.id ? '#' + e.id : ''; const c = typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\\s+/).slice(0, 2).join('.') : ''; const txt = (e.innerText || e.getAttribute('aria-label') || e.value || '').trim().slice(0, 30); return (t + id + c).slice(0, 60) + (txt ? ' "' + txt + '"' : ''); };
  const vis = e => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !e.closest('[inert],[aria-hidden="true"]'); };
  const look = e => { const s = getComputedStyle(e); return [s.outlineStyle + ' ' + s.outlineWidth + ' ' + s.outlineColor, s.boxShadow, s.borderColor + ' ' + s.borderWidth, s.backgroundColor, s.color, s.textDecorationLine].join('|'); };
  const els = [...document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable=true]')]
    .filter(e => vis(e) && !e.disabled && !(e.getAttribute('tabindex') !== null && Number(e.getAttribute('tabindex')) < 0)).slice(0, 300);
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  window.__tp = { els, sel, look, before: els.map(look), positive: els.filter(e => Number(e.getAttribute('tabindex')) > 0).map(sel).slice(0, 5) };
  return els.length;
})()`;
const STEP = `(() => { const t = window.__tp; const a = document.activeElement; const i = t.els.indexOf(a);
  if (!a || a === document.body || a === document.documentElement) return { i: -2 };
  const r = a.getBoundingClientRect();
  return { i, sel: t.sel(a), top: r.top + scrollY, changed: i >= 0 ? t.look(a) !== t.before[i] : true, inPage: true };
})()`;

export async function keyboardCheck(page: Page, tag = ''): Promise<Finding[]> {
  const url = page.url(); const out: Finding[] = [];
  const f = (severity: Finding['severity'], rule: string, message: string, examples?: string[]) => out.push({ type: 'a11y', severity, url, message: `${tag}[${rule}] ${message}`, evidence: { rule, wcag: WCAG[rule], ...(examples?.length ? { examples: examples.slice(0, KEY_LIMITS.examples) } : {}) } });
  const w = await within(world(page), 5000, null);
  if (!w) return [{ type: 'a11y', severity: 'minor', url, message: `${tag}[keyboard-incomplete] Keyboard check incomplete: the page did not respond. Results for this page are unknown.`, evidence: { rule: 'keyboard-incomplete' } }];
  let hung = false;
  const work = async () => {
    const n: number = await w.run(SETUP);
    if (!n) return;
    const seen = new Set<number>(); const noFocusStyle: string[] = []; const steps: any[] = []; let stuck = 0, trapped: string | null = null;
    const max = Math.min(KEY_LIMITS.tabs, n * 2 + 5);
    for (let k = 0; k < max; k++) {
      await page.keyboard.press('Tab');
      const s = await w.run(STEP); steps.push(s);
      if (s.i >= 0) { if (!seen.has(s.i) && !s.changed) noFocusStyle.push(s.sel); seen.add(s.i); }
      const prev = steps[steps.length - 2];
      if (prev && prev.i === s.i && s.i !== -2) { if (++stuck >= 3) { trapped = s.sel ?? 'an element'; break; } } else stuck = 0;
      if (seen.size === n && s.i === -2) break;   // everything reached and focus left the page: normal end
    }
    // a cycle that never leaves a small group while other elements stay unreachable is a trap as well
    if (!trapped && seen.size < n) {
      const tail = steps.slice(-Math.min(steps.length, 20)).map(s => s.i);
      const loop = new Set(tail); if (tail.length >= 20 && loop.size <= 4 && !loop.has(-2)) trapped = steps[steps.length - 1].sel ?? 'a group of elements';
    }
    if (trapped) f('major', 'keyboard-trap', `Keyboard focus gets stuck at ${trapped}: keyboard users can't get past it.`);
    const missed: string[] = await w.run(`window.__tp.els.map((e, i) => ${JSON.stringify([...seen])}.includes(i) ? null : window.__tp.sel(e)).filter(Boolean)`);
    if (missed.length && !trapped) f('major', 'keyboard-unreachable', `${missed.length} interactive element(s) can't be reached with the Tab key.`, missed);
    if (noFocusStyle.length) f('major', 'focus-visible', `${noFocusStyle.length} element(s) show no visible change when focused: keyboard users can't see where they are.`, noFocusStyle);
    const positive: string[] = await w.run('window.__tp.positive');
    if (positive.length) f('minor', 'tabindex-positive', `Positive tabindex changes the natural focus order (${positive.length} element(s)).`, positive);
    let jumps = 0; const jumpEx: string[] = []; let last: any = null;
    for (const s of steps) { if (s.i < 0) { last = null; continue; } if (last && last.top - s.top > KEY_LIMITS.jumpPx) { jumps++; jumpEx.push(`${last.sel} → ${s.sel}`); } last = s; }
    if (jumps) f('minor', 'focus-order', `Focus jumps back up the page ${jumps} time(s): the Tab order doesn't follow the layout.`, jumpEx);
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    const r = await Promise.race([work().then(() => 'ok'), new Promise(res => { timer = setTimeout(() => res('timeout'), KEY_LIMITS.timeoutMs); })]);
    if (r === 'timeout') hung = true;
    if (r === 'timeout') f('minor', 'keyboard-incomplete', 'Keyboard check incomplete: the page did not respond in time. Results for this page are unknown.');
  } catch (e: any) { hung = true; f('minor', 'keyboard-incomplete', 'Keyboard check incomplete: it could not run on this page. Results for this page are unknown.'); }
  finally {
    clearTimeout(timer);
    if (!hung) await within(w.run('document.activeElement && document.activeElement.blur && document.activeElement.blur(); scrollTo(0, 0)'), 3000, undefined);   // leave no focus ring for later screenshots
    await within(w.close(), 2000, undefined);
  }
  if (!hung) out.push(...await within(motionCheck(page, tag), 10_000, []));
  return out;
}

/** With prefers-reduced-motion: reduce, endless or long animations should stop. */
export async function motionCheck(page: Page, tag = ''): Promise<Finding[]> {
  const url = page.url();
  try {
    await within(page.emulateMedia({ reducedMotion: 'reduce' }), 3000, undefined);
    await page.waitForTimeout(300);
    const w = await world(page);
    let bad: string[] = [];
    try {
      bad = await w.run(`document.getAnimations().filter(a => a.playState === 'running' && (a.effect?.getComputedTiming().iterations === Infinity || (a.effect?.getComputedTiming().activeDuration ?? 0) > 5000))
        .map(a => { const t = a.effect?.target; return t ? (t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + (typeof t.className === 'string' && t.className.trim() ? '.' + t.className.trim().split(/\\s+/)[0] : '')).slice(0, 60) : 'animation'; }).slice(0, 5)`);
    } finally { await w.close(); }
    return bad.length ? [{ type: 'a11y', severity: 'minor', url, message: `${tag}[reduced-motion] ${bad.length} endless or long animation(s) keep running when the user asks for reduced motion.`, evidence: { rule: 'reduced-motion', wcag: WCAG['reduced-motion'], examples: bad } }] : [];
  } catch { return []; }
  finally { await within(page.emulateMedia({ reducedMotion: null }), 3000, undefined); }
}

const WCAG: Record<string, string[]> = { 'keyboard-trap': ['wcag2a', 'wcag212'], 'keyboard-unreachable': ['wcag2a', 'wcag211'], 'focus-visible': ['wcag2aa', 'wcag247'],
  'tabindex-positive': ['wcag2a', 'wcag243'], 'focus-order': ['wcag2a', 'wcag243'], 'reduced-motion': ['wcag21aaa', 'wcag233'], 'keyboard-incomplete': [] };
