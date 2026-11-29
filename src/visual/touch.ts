/** Phase 4 step 4: touch crawl. On an emulated device page, tap menu toggles (hamburger, "Menu", aria-expanded=false)
 *  and hand any newly visible links to the main crawl. Only toggles are tapped: never links, submit buttons or anything
 *  whose label looks destructive. Device contexts block writes anyway. */
import type { Page } from 'playwright-core';
import { collectLinks, type PageTools } from '../engine/explorer.js';
import { linkIsDangerous } from '../engine/safety.js';

export const TOUCH_LIMITS = { toggles: 3 };
const TOGGLE = 'button[aria-expanded="false"], [role="button"][aria-expanded="false"], button[aria-controls], [aria-label*="menu" i]:not(a[href]), [class*="hamburger" i]:not(a[href]), [class*="menu-toggle" i]:not(a[href]), [class*="navbar-toggler" i]';

export async function touchExplore(page: Page, tools: PageTools): Promise<{ tapped: number; added: string[] }> {
  const visibleLinks = async () => new Set((await page.$$eval('a[href]', as => as.filter(a => { const r = a.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(a).visibility !== 'hidden'; }).map(a => (a as HTMLAnchorElement).href)).catch(() => [] as string[])));
  const before = await visibleLinks(); const added: string[] = []; let tapped = 0;
  const els = await page.$$(TOGGLE).catch(() => []);
  for (const el of els) {
    if (tapped >= TOUCH_LIMITS.toggles) break;
    const info = await el.evaluate(e => ({ tag: e.tagName, type: (e as HTMLButtonElement).type, inForm: !!e.closest('form'), label: [(e as HTMLElement).innerText, e.getAttribute('aria-label'), e.getAttribute('title')].filter(Boolean).join(' ').slice(0, 100), visible: (() => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })() })).catch(() => null);
    if (!info || !info.visible) continue;
    if (info.tag === 'A' || (info.tag === 'BUTTON' && info.type === 'submit' && info.inForm)) continue;
    if (linkIsDangerous('https://x.invalid/', info.label)) continue;   // label-based filter (delete, logout, ...)
    const startUrl = page.url();
    if (await el.tap({ timeout: 3000 }).then(() => true, () => false)) tapped++;
    await page.waitForTimeout(400);
    if (page.url() !== startUrl) { await page.goBack().catch(() => {}); continue; }   // a "toggle" that navigated: undo
  }
  if (!tapped) return { tapped, added };
  const after = await visibleLinks();
  for (const { href, text } of await collectLinks(page).catch(() => [])) {
    if (after.has(href) && !before.has(href) && tools.enqueue(href, text)) added.push(href);
  }
  return { tapped, added };
}
