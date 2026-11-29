/**
 * Stable screenshots for visual regression (SCOPE-3 step 2). Runs inside the normal crawl (explore's onPage hook), so it
 * inherits every Phase 1 safety rule (egress proxy, safe mode, SSRF guard). Determinism: fixed viewports, animations and
 * carets disabled, fonts loaded, network idle, customer masks painted as solid boxes, height capped.
 */
import type { Page } from 'playwright-core';
import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { PageTools } from '../engine/explorer.js';
import type { DeviceTarget } from './devices.js';
import type { Finding } from '../engine/types.js';
import { checkMobile } from './mobile-checks.js';
import { DEVICES } from './devices.js';
/** A viewport may not be named like a device target ("pixel-8-portrait"): they'd share screenshot keys and files. */
const DEVICE_NAME = new RegExp(`^(${DEVICES.map(d => d.id).join('|')})-(portrait|landscape)$`);
import { touchExplore } from './touch.js';
import { auditPage } from '../a11y/audit.js';

export interface Viewport { name: string; width: number; height: number; }
export const DEFAULT_VIEWPORTS: Viewport[] = [{ name: 'desktop', width: 1280, height: 800 }, { name: 'mobile', width: 390, height: 844 }];
export const LIMITS = { maxHeight: 8000, maxWidth: 1920, maxShots: 150, maskLen: 200, masks: 30 };
export interface Shot { key: string; viewport: string; path: string; file: string; width: number; height: number; }

/** "desktop /pricing?plan=a" — stable identity of a screenshot across runs. */
export function shotKey(viewport: string, url: string) {
  const u = new URL(url); return `${viewport} ${u.pathname}${u.search}`.slice(0, 500);
}
export const shotFile = (key: string) => `visual/${createHash('sha256').update(key).digest('hex').slice(0, 24)}.png`;

/** Masks are CSS selectors chosen by the customer: bounded and checked before use. */
export function cleanMasks(masks: unknown): string[] {
  if (!Array.isArray(masks)) return [];
  return masks.filter((m): m is string => typeof m === 'string' && m.trim().length > 0 && m.length <= LIMITS.maskLen && !/[{}<>]/.test(m)).slice(0, LIMITS.masks);
}
export function cleanViewports(v: unknown): Viewport[] {
  if (!Array.isArray(v) || !v.length) return DEFAULT_VIEWPORTS;
  return v.filter((x: any) => x && /^[a-z0-9-]{1,20}$/.test(x.name) && !DEVICE_NAME.test(x.name) && Number.isInteger(x.width) && Number.isInteger(x.height) && x.width >= 200 && x.width <= LIMITS.maxWidth && x.height >= 200 && x.height <= 2000).slice(0, 4);
}

async function shoot(page: Page, name: string, vw: number, vh: number, masks: string[], outDir: string, shots: Shot[]) {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  await page.evaluate(() => (document as any).fonts?.ready).catch(() => {});
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  const docH = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)).catch(() => vh);
  const height = Math.min(Math.max(vh, docH), LIMITS.maxHeight);
  const locs = [];
  for (const m of masks) { try { locs.push(page.locator(m)); } catch { /* invalid selector: skipped */ } }
  const buf = await page.screenshot({ fullPage: height > vh, clip: height > vh ? { x: 0, y: 0, width: vw, height } : undefined,
    animations: 'disabled', caret: 'hide', mask: locs, maskColor: '#FF00FF', scale: 'css', timeout: 15_000 }).catch(() => null);
  if (!buf) return;
  const key = shotKey(name, page.url()); const file = shotFile(key);
  await mkdir(join(outDir, 'visual'), { recursive: true });
  await writeFile(join(outDir, file), buf, { mode: 0o600 });
  shots.push({ key, viewport: name, path: new URL(page.url()).pathname, file, width: vw, height });
}

/** A hostile page can make in-page work hang: never wait longer than ms (the page is closed/reused anyway). */
function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let t: NodeJS.Timeout; return Promise.race([p.catch(() => fallback), new Promise<T>(r => { t = setTimeout(() => r(fallback), ms); })]).finally(() => clearTimeout(t));
}

/** Screenshot-key prefix: Chromium keeps the plain names (existing baselines stay valid); others get "webkit:" etc. */
export const enginePrefix = (engine: string | undefined) => (!engine || engine === 'chromium' ? '' : engine + ':');
/** Firefox can't emulate mobile devices (no isMobile/touch): devices run on Chromium and WebKit only. */
export const engineSupportsDevices = (engine: string | undefined) => engine !== 'firefox';

export function makeCapturer(outDir: string, viewports: Viewport[], masks: string[], shots: Shot[], devices: DeviceTarget[] = [], findings?: Finding[], engine?: string, a11y?: unknown) {
  const pre = enginePrefix(engine); if (!engineSupportsDevices(engine)) devices = [];
  const devPages = new Map<string, Page>();   // one emulated context + page per device/orientation, kept for the whole run
  return async (page: Page, tools?: PageTools) => {
    if (shots.length >= LIMITS.maxShots) return;
    const original = page.viewportSize();
    try {
      for (const vp of viewports) {
        if (shots.length >= LIMITS.maxShots) break;
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await shoot(page, pre + vp.name, vp.width, vp.height, masks, outDir, shots);
      }
    } finally { if (original) await page.setViewportSize(original).catch(() => {}); }
    if (!devices.length || !tools) return;
    const url = page.url(); const cookies = await page.context().cookies().catch(() => []);   // logged-in session carries over
    for (const d of devices) {
      if (shots.length >= LIMITS.maxShots) break;
      let p = devPages.get(d.name);
      if (!p) {
        const ctx = await tools.newDeviceContext({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.dpr, isMobile: d.mobile, hasTouch: d.touch, userAgent: d.ua });
        p = await ctx.newPage(); devPages.set(d.name, p);
      }
      if (cookies.length) await p.context().addCookies(cookies).catch(() => {});
      // The whole device step has ONE time limit: a hostile page (endless script) can hang any in-page call.
      const HUNG = Symbol('hung'); const page_ = p;
      const work = async () => {
        if (!(await page_.goto(url, { waitUntil: 'networkidle', timeout: 20_000 }).catch(() => null))) return null;
        await shoot(page_, pre + d.name, d.width, d.height, masks, outDir, shots);
        const fs = await checkMobile(page_, pre + d.name);
        if (a11y) fs.push(...await auditPage(page_, a11y, `[${pre}${d.name}] `));   // Phase 7: WCAG on each device (no keyboard walk on touch devices)
        if (d === devices[0]) await touchExplore(page_, tools).catch(() => {});
        return fs;
      };
      const res = await withTimeout<Awaited<ReturnType<typeof work>> | typeof HUNG>(work(), a11y ? 70_000 : 45_000, HUNG);
      if (res === HUNG) {   // drop the stuck page; the next page gets a fresh one
        if (findings) findings.push({ type: 'mobile', severity: 'info', url, message: `[${d.name}] Device checks stopped: the page did not respond in time.` });
        await p.close({ runBeforeUnload: false }).catch(() => {}); devPages.delete(d.name); continue;
      }
      if (res && findings) findings.push(...res);   // one device is enough to discover mobile-only pages
    }
  };
}
