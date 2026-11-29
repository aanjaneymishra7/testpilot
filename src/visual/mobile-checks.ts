/** Phase 4 step 3: mobile usability checks, run on each emulated device page. Read-only (only measures the page). */
import type { Page } from 'playwright-core';
import type { Finding } from '../engine/types.js';

export const MOBILE_LIMITS = { tap: 44, minFont: 12, fixedShare: 0.3, examples: 5, maxTargets: 300 };

interface Measured { overflow: number; widest: string | null; meta: string | null; small: string[]; overlap: string[]; tinyText: number; tinyEx: string[]; fixed: Array<{ sel: string; share: number }>; }

// Plain-JS source (not a TS function): the TS runner adds helpers like __name() that don't exist inside the page.
const PROBE = `(L) => {
    const sel = (e) => { const t = e.tagName.toLowerCase(); const id = e.id ? '#' + e.id : ''; const c = typeof e.className === 'string' && e.className.trim() ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : ''; return (t + id + c).slice(0, 80); };
    const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0; };
    const vw = document.documentElement.clientWidth, vh = window.innerHeight;
    // 1. sideways scrolling
    const sw = Math.min(window.screen.width, window.innerWidth, vw);   // mobile Chrome shrinks wide pages to fit, so compare with the SCREEN
    const overflow = Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0) - sw;
    let widest = null, wr = sw;
    if (overflow > 1) for (const e of Array.from(document.body?.querySelectorAll('*') ?? []).slice(0, 3000)) { const r = e.getBoundingClientRect(); if (r.right > wr + 1) { wr = r.right; widest = sel(e); } }
    // 2. viewport meta
    const meta = document.querySelector('meta[name="viewport" i]')?.getAttribute('content') ?? null;
    // 3. tap targets (inline links inside running text are exempt, as in WCAG 2.5.8)
    const targets = Array.from(document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[onclick]'))
      .filter(e => vis(e) && !(e.tagName === 'A' && getComputedStyle(e).display === 'inline' && e.closest('p,li,td'))).slice(0, L.maxTargets);
    const rects = targets.map(e => e.getBoundingClientRect());
    const small = targets.filter((_, i) => rects[i].width < L.tap || rects[i].height < L.tap).map(e => \`\${sel(e)} (\${Math.round(e.getBoundingClientRect().width)}×\${Math.round(e.getBoundingClientRect().height)})\`);
    const overlap = [];
    for (let i = 0; i < rects.length && overlap.length < L.examples; i++) for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      if (targets[i].contains(targets[j]) || targets[j].contains(targets[i])) continue;
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2) { overlap.push(\`\${sel(targets[i])} / \${sel(targets[j])}\`); break; }
    }
    // 4. small text
    let tinyText = 0; const tinyEx = []; const done = new Set();
    const w = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(), k = 0; n && k < 5000; n = w.nextNode(), k++) {
      const p = n.parentElement; if (!p || done.has(p) || !n.textContent?.trim() || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(p.tagName) || !vis(p)) continue;
      done.add(p); if (parseFloat(getComputedStyle(p).fontSize) < L.minFont) { tinyText++; if (tinyEx.length < L.examples) tinyEx.push(\`\${sel(p)} (\${getComputedStyle(p).fontSize})\`); }
    }
    // 5. fixed/sticky elements covering the screen
    const fixed = [];
    for (const e of Array.from(document.body?.querySelectorAll('*') ?? []).slice(0, 3000)) {
      const pos = getComputedStyle(e).position; if ((pos !== 'fixed' && pos !== 'sticky') || !vis(e)) continue;
      const r = e.getBoundingClientRect(); const area = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      const share = area / (vw * vh); if (share > L.fixedShare) fixed.push({ sel: sel(e), share: Math.round(share * 100) });
    }
    return { overflow, widest, meta, small, overlap, tinyText, tinyEx, fixed };
}`;

export async function checkMobile(page: Page, device: string): Promise<Finding[]> {
  const m: Measured | null = await page.evaluate(`(${PROBE})(${JSON.stringify(MOBILE_LIMITS)})`).catch(() => null) as any;
  if (!m) return [];
  const url = page.url(); const out: Finding[] = [];
  const f = (severity: Finding['severity'], message: string, evidence?: unknown) => out.push({ type: 'mobile', severity, url, message: `[${device}] ${message}`, evidence });
  const goodMeta = !!m.meta && /width\s*=\s*device-width/i.test(m.meta);
  if (m.overflow > 1 && goodMeta) f('minor', `Page scrolls sideways by ${m.overflow}px: content is wider than the screen.`, { widest: m.widest });
  if (!m.meta) f('major', 'No <meta name="viewport"> tag: phones show the desktop layout zoomed out.');
  else {
    if (!/width\s*=\s*device-width/i.test(m.meta)) f('major', `The viewport tag doesn't set width=device-width ("${m.meta.slice(0, 80)}").`);
    const max = /maximum-scale\s*=\s*([\d.]+)/i.exec(m.meta);
    if (/user-scalable\s*=\s*(no|0)/i.test(m.meta) || (max && Number(max[1]) < 2)) f('minor', 'The viewport tag blocks zooming (user-scalable=no or maximum-scale < 2): an accessibility problem.');
  }
  if (m.small.length) f('minor', `${m.small.length} tap target(s) smaller than ${MOBILE_LIMITS.tap}×${MOBILE_LIMITS.tap}px.`, { examples: m.small.slice(0, MOBILE_LIMITS.examples) });
  if (m.overlap.length) f('minor', `Tap targets overlap, so taps can hit the wrong one.`, { examples: m.overlap });
  if (m.tinyText) f('minor', `${m.tinyText} text block(s) smaller than ${MOBILE_LIMITS.minFont}px.`, { examples: m.tinyEx });
  for (const x of m.fixed.slice(0, MOBILE_LIMITS.examples)) f('minor', `A fixed/sticky element covers ${x.share}% of the screen (${x.sel}).`);
  return out;
}
