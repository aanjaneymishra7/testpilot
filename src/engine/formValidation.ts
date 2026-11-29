import type { Page, Response } from 'playwright-core';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Finding } from './types.js';
import { evidenceSnippet } from './redact.js';
import { isDangerous } from './safety.js';

const VALID: Record<string, string> = { email: 'qa.bot@example.com', tel: '9876543210', number: '5', url: 'https://example.com', date: '2026-01-15', password: 'Test#12345' };

export const PAYLOADS: Array<{ label: string; value: string; for?: string[]; expectReject?: boolean }> = [
  { label: 'very long input (5000 chars)', value: 'A'.repeat(5000) },
  { label: 'XSS probe', value: '"><img src=x onerror="window.__tpxss=1">' },
  { label: 'SQL injection probe', value: "' OR '1'='1' -- " },
  { label: 'Unicode / Hindi / emoji', value: 'नमस्ते 測試 😀 Ünïcødé' },
  { label: 'only whitespace', value: '     ' },
  { label: 'invalid email', value: 'not-an-email', for: ['email'], expectReject: true },
  { label: 'invalid phone', value: 'abc123', for: ['tel'], expectReject: true },
  { label: 'negative number', value: '-999999', for: ['number'] },
];

interface Field { selector: string; type: string; name: string; }

/** For each form on the page, submits edge-case values one field at a time and watches for crashes, 5xx, XSS. */
export async function testForms(page: Page, outDir: string, maxSubmits = 20, opts: { aggressive?: boolean } = {}): Promise<Finding[]> {
  const findings: Finding[] = [];
  const pageUrl = page.url();
  const metas = await page.$$eval('form', fs => fs.map(f => ({
    action: f.getAttribute('action') || '', id: f.id, className: (f.getAttribute('class') || '').slice(0, 120),
    // ALL text of each submit button (visible + aria-label + value + title): a hidden label must not mask a visible 'Delete'
    buttons: [...f.querySelectorAll('button, input[type=submit]')].map(b => [(b as HTMLElement).innerText, (b as HTMLInputElement).value, b.getAttribute('aria-label'), b.getAttribute('title')].filter(Boolean).join(' | ').trim()),
  })));
  const forms = await page.$$eval('form', fs => fs.map((f, fi) => {
    f.setAttribute('data-tpform', String(fi));
    return [...f.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=file]), textarea')]
      .map((el, i) => { el.setAttribute('data-tpf', `${fi}-${i}`); const e = el as HTMLInputElement; return { selector: `[data-tpf="${fi}-${i}"]`, type: (e.type || 'text').toLowerCase(), name: e.name || e.id || e.getAttribute('aria-label') || `field${i}` }; });
  }));
  let submits = 0;

  for (let fi = 0; fi < forms.length; fi++) {
    const fields: Field[] = forms[fi];
    if (!fields.length || fields.some(f => f.type === 'password')) continue; // login forms are handled by auth tests
    const m = metas[fi];
    const danger = m.buttons.some(b => isDangerous({ label: b, allText: b, tag: 'button' })) || isDangerous({ label: 'form', className: m.className, id: m.id, formAction: m.action });
    if (danger && !opts.aggressive) {
      findings.push({ type: 'form-validation', severity: 'info', url: pageUrl, message: `Skipped form "${m.buttons.join(' / ') || m.id || m.action}": it looks destructive or sends something to real people. Use --aggressive on staging to include it.` });
      continue;
    }
    for (const field of fields) {
      for (const p of PAYLOADS) {
        if (p.for && !p.for.includes(field.type)) continue;
        if (++submits > maxSubmits) return findings;
        await page.goto(pageUrl, { waitUntil: 'networkidle' }).catch(() => {});
        await page.$$eval('form', fs => fs.forEach((f, i) => {
          f.setAttribute('data-tpform', String(i));
          f.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=file]), textarea').forEach((el, j) => el.setAttribute('data-tpf', `${i}-${j}`));
        }));
        const responses: Response[] = []; const errors: string[] = [];
        const onRes = (r: Response) => { if (['xhr', 'fetch', 'document'].includes(r.request().resourceType())) responses.push(r); };
        const onErr = (e: Error) => { if (!(!opts.aggressive && /Failed to fetch|NetworkError|Load failed|ERR_BLOCKED_BY_CLIENT/i.test(e.message))) errors.push(e.message); }; // in safe mode that's just our write block
        page.on('response', onRes); page.on('pageerror', onErr);
        try {
          for (const f of fields) {
            const v = f === field ? p.value : VALID[f.type] ?? (/name/i.test(f.name) ? 'Asha Tester' : 'QA test');
            await page.locator(f.selector).fill(v, { timeout: 2000 }).catch(() => {});
          }
          // bypass client-side validation so we test the SERVER
          await page.locator(`form[data-tpform="${fi}"]`).evaluate(f => { (f as HTMLFormElement).noValidate = true; (f as HTMLFormElement).requestSubmit(); }).catch(() => {});
          await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
          await page.waitForTimeout(300);
        } finally { page.off('response', onRes); page.off('pageerror', onErr); }

        const repro = [`Open ${pageUrl}`, `Enter ${p.label} into "${field.name}"${p.value.length < 60 ? `: ${p.value}` : ''}`, 'Fill other fields with valid data', 'Submit the form'];
        const shot = async (tag: string) => { await mkdir(outDir, { recursive: true }); const f = join(outDir, `${tag}-${findings.length}.png`); await page.screenshot({ path: f, fullPage: true }).catch(() => {}); return f; };
        const fail = responses.find(r => r.status() >= 500);
        if (fail) findings.push({ type: 'form-validation', severity: 'major', url: pageUrl, message: `Server error ${fail.status()} on ${fail.request().method()} ${new URL(fail.url()).pathname} when "${field.name}" = ${p.label}`, repro, screenshot: await shot('form-5xx'), evidence: evidenceSnippet(await fail.text().catch(() => '')) });
        if (await page.evaluate(() => (window as any).__tpxss === 1).catch(() => false)) findings.push({ type: 'form-validation', severity: 'critical', url: page.url(), message: `XSS: payload in "${field.name}" executed JavaScript`, repro, screenshot: await shot('xss') });
        if (errors.length) findings.push({ type: 'form-validation', severity: 'minor', url: pageUrl, message: `JS error after submitting ${p.label} in "${field.name}": ${errors[0]}`, repro });
        if (p.expectReject) {
          const ok = responses.find(r => r.request().method() !== 'GET' && r.status() < 300);
          if (ok) findings.push({ type: 'form-validation', severity: 'minor', url: pageUrl, message: `Server accepted ${p.label} "${p.value}" in "${field.name}" (${ok.status()})`, repro });
        }
      }
    }
  }
  return findings;
}
