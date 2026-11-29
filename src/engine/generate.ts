import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RunResult } from './types.js';

/** Turns an exploration into deterministic regression tests that run in CI with no AI cost. */
export async function generateTests(result: RunResult, outDir: string): Promise<string[]> {
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  const q = (s: string) => JSON.stringify(s);

  const ui: string[] = [`import { test, expect } from '@playwright/test';`, ''];
  const byPage = new Map<string, typeof result.steps>();
  for (const s of result.steps) { if (!byPage.has(s.url)) byPage.set(s.url, []); byPage.get(s.url)!.push(s); }
  for (const [url, steps] of byPage) {
    ui.push(`test(${q('explore ' + new URL(url).pathname)}, async ({ page }) => {`);
    ui.push(`  const errors: string[] = [];`, `  page.on('pageerror', e => errors.push(e.message));`);
    ui.push(`  const res = await page.goto(${q(url)});`, `  expect(res?.status()).toBeLessThan(400);`);
    for (const s of steps) {
      if (['identifier', 'password', 'otp'].includes(s.selector ?? '')) { ui.push(`  // OTP login step (${s.selector}) is done by TestPilot auth; replay with a saved storageState`); continue; }
      if (s.action === 'fill') ui.push(`  await page.locator(${q(s.selector!)}).first().fill(${q(s.value ?? '')});`);
      if (s.action === 'click' && s.selector) ui.push(`  await page.locator(${q(s.selector!)}).first().click();`);
    }
    ui.push(`  expect(errors).toEqual([]);`, `});`, '');
  }

  const api: string[] = [`import { test, expect } from '@playwright/test';`, ''];
  const seen = new Set<string>();
  for (const r of result.requests) {
    const key = `${r.method} ${r.url.split('?')[0]}`;
    if (r.url.includes('[REDACTED]') || seen.has(key) || !r.status || r.status >= 400 || r.method !== 'GET' || !r.responseHeaders?.['content-type']?.includes('json')) continue;
    seen.add(key);
    api.push(`test(${q('api ' + key)}, async ({ request }) => {`);
    api.push(`  const res = await request.get(${q(r.url)});`, `  expect(res.status()).toBe(${r.status});`);
    try {
      const sh = r.responseShape as { kind?: string; shape?: unknown } | undefined;
      const keys = sh?.kind === 'json' && sh.shape && typeof sh.shape === 'object' && !Array.isArray(sh.shape) ? Object.keys(sh.shape) : [];
      if (keys.length) api.push(`  const body = await res.json();`, ...keys.slice(0, 10).map(k => `  expect(body).toHaveProperty(${q(k)});`));
    } catch {}
    api.push(`});`, '');
  }

  const files = [join(outDir, 'ui.spec.ts'), join(outDir, 'api.spec.ts'), join(outDir, 'run.json')];
  await writeFile(files[0], ui.join('\n'), { mode: 0o600 });
  await writeFile(files[1], api.join('\n'), { mode: 0o600 });
  await writeFile(files[2], JSON.stringify(result, null, 2), { mode: 0o600 });
  return files;
}
