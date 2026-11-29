/**
 * Downloadable run report (HTML + PDF) written into the run's folder when a run finishes, so it shows up in Files.
 *  - API runs: one row per named test from the API checks (what it did, the request, the response, pass/fail).
 *  - Website runs: instruction steps, then per page: loads cleanly, accessibility, mobile.
 * Everything is escaped; the PDF is printed from our own static HTML with JavaScript off and the network blocked.
 * Evidence is already redacted by the engines (tokens, cookies, secrets).
 */
import { writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { RunResult, Finding } from '../engine/types.js';
import type { ApiTestCase } from '../api-testing/checks.js';
import { launchBrowser } from '../engine/browser.js';
import { incr } from '../platform/metrics.js';

type Sev = 'critical' | 'major' | 'minor' | 'info';
export interface ReportTest {
  name: string; what: string; count?: number;
  request?: { method: string; url: string; who?: string; body?: string };
  response?: { status?: number; ms?: number; body?: string; text?: string };
  status: 'pass' | 'fail' | 'skipped'; notes: Array<{ severity: Sev; message: string }>;
}
export interface Brand { name?: string; watermark?: string; color?: string }
export interface ReportMeta { kind: 'API' | 'Website'; target: string; title?: string; mode?: string; who?: string; runId: string; when: string; extra?: Array<[string, number]>;
  /** Phase 13 */ brand?: Brand; verdict?: string | null; diffs?: Array<{ key: string; kind: string; status: string; ratio?: number | null }> }
/** Org branding, validated (it's printed into the report). */
export function cleanBrand(b: any): Brand | undefined {
  if (!b || typeof b !== 'object') return undefined; const o: Brand = {};
  if (typeof b.name === 'string' && b.name.trim()) o.name = b.name.trim().slice(0, 60);
  if (typeof b.watermark === 'string' && b.watermark.trim()) o.watermark = b.watermark.trim().slice(0, 40);
  if (typeof b.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(b.color)) o.color = b.color;
  return Object.keys(o).length ? o : undefined;
}

const ORDER: Record<string, number> = { critical: 0, major: 1, minor: 2, info: 3 };
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[c]);
const shorten = (s: string, n: number) => { const t = s.replace(/(.)\1{30,}/g, (m, c) => `${c}…(${m.length} chars)`); return t.length > n ? t.slice(0, n) + '…' : t; };
const statusOf = (notes: ReportTest['notes']): ReportTest['status'] => notes.some(n => n.severity !== 'info') ? 'fail' : 'pass';

/** API run → tests (named by the checks themselves). */
export function apiTests(cases: ApiTestCase[], target: string): ReportTest[] {
  const rel = (u: string) => { try { const a = new URL(u), b = new URL(target); return a.origin === b.origin ? a.pathname + a.search : u; } catch { return u; } };
  return cases.map(c => {
    const ev = c.requests[c.requests.length - 1], q = ev?.request, r = ev?.response;
    const notes = [...c.findings].sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
    return { name: c.name, what: c.what, count: c.count,
      request: q && { method: q.method, url: rel(q.url), who: q.identity === 'anonymous' ? 'no login' : q.identity, body: q.body },
      response: r ? { status: r.status, ms: r.ms, body: r.body } : { text: 'Not sent: blocked by TestPilot safety rules' },
      status: r ? statusOf(notes) : (notes.length ? statusOf(notes) : 'skipped'), notes };
  });
}

/** Website run → tests: instruction steps, then per page (loads, accessibility, mobile). */
export function webTests(run: RunResult): ReportTest[] {
  const out: ReportTest[] = [];
  for (const s of run.journey ?? [])
    out.push({ name: (s as any).test ? `Test "${(s as any).test}" · step ${s.n}` : `Instruction step ${s.n}`, what: s.text, response: { text: s.reason ?? (s.status === 'passed' ? 'Done' : s.status) },
      status: s.status === 'passed' ? 'pass' : s.status === 'skipped' ? 'skipped' : 'fail',
      notes: s.status === 'passed' || s.status === 'skipped' ? [] : [{ severity: 'major', message: s.reason ?? 'Step failed' }] });
  const used = new Set<Finding>();
  const on = (page: string, pick: (f: Finding) => boolean) => run.findings.filter(f => !used.has(f) && pick(f) && sameUrl(f.url, page)).map(f => (used.add(f), f));
  const note = (fs: Finding[]) => fs.map(f => ({ severity: f.severity as Sev, message: f.message })).sort((a, b) => ORDER[a.severity] - ORDER[b.severity]);
  for (const page of run.pagesVisited.slice(0, 300)) {
    const doc = run.requests.find(r => sameUrl(r.url, page) && r.status);
    const loads = on(page, f => ['http-error', 'page-crash', 'console-error', 'broken-link', 'form-validation'].includes(f.type));
    out.push({ name: 'Page loads cleanly', what: 'Opens the page and checks it loads without broken links, failed requests or JavaScript errors',
      request: { method: 'GET', url: page }, response: { status: doc?.status, text: loads.length ? `${loads.length} problem(s)` : 'No errors' }, status: statusOf(note(loads)), notes: note(loads) });
    const a11y = on(page, f => f.type === 'a11y');
    out.push({ name: 'Accessibility (WCAG 2.2)', what: 'Runs an axe-core audit: alt text, contrast, labels, ARIA, keyboard names', request: { method: 'GET', url: page },
      response: { text: a11y.length ? `${a11y.length} rule(s) broken` : 'No violations' }, status: statusOf(note(a11y)), notes: note(a11y) });
    const mob = on(page, f => f.type === 'mobile');
    if (mob.length || (run as any).devices?.length) out.push({ name: 'Mobile layout', what: 'Checks the page on phone screens: sideways scrolling, tap target size, text size, viewport tag',
      request: { method: 'GET', url: page }, response: { text: mob.length ? `${mob.length} problem(s)` : 'Fits the screen' }, status: statusOf(note(mob)), notes: note(mob) });
  }
  const rest = run.findings.filter(f => !used.has(f) && f.type !== 'journey');
  for (const f of rest) out.push({ name: 'Other check', what: f.type, request: f.url ? { method: 'GET', url: f.url } : undefined, response: { text: '' }, status: statusOf([{ severity: f.severity as Sev, message: '' }]), notes: [{ severity: f.severity as Sev, message: f.message }] });
  return out;
}
function sameUrl(a: string, b: string) { try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname.replace(/\/$/, '') === y.pathname.replace(/\/$/, '') && x.search === y.search; } catch { return a === b; } }

/** Caps keep the report bounded however many findings a run produces (the summary numbers still count everything). */
export const REPORT_LIMITS = { rows: 1500, issues: 500 };

export function renderReport(meta: ReportMeta, tests: ReportTest[], issues: Array<{ severity: string; type: string; message: string }>): string {
  const failed = tests.filter(t => t.status === 'fail').length, passed = tests.filter(t => t.status === 'pass').length, skipped = tests.length - failed - passed;
  const stats: Array<[string, number, string?]> = [['tests', tests.length], ['passed', passed, '#16a34a'], ['failed', failed, '#dc2626'], ...(skipped ? [['skipped', skipped] as [string, number]] : []), ...(meta.extra ?? []), ['issues', issues.length]];
  const sorted = [...issues].sort((a, b) => (ORDER[a.severity] ?? 9) - (ORDER[b.severity] ?? 9));
  const moreIssues = Math.max(0, sorted.length - REPORT_LIMITS.issues); sorted.length = Math.min(sorted.length, REPORT_LIMITS.issues);
  // failed tests first in the cut, so a cap never hides failures behind passes
  const shown = tests.length > REPORT_LIMITS.rows ? [...tests.filter(t => t.status === 'fail'), ...tests.filter(t => t.status !== 'fail')].slice(0, REPORT_LIMITS.rows) : tests;
  const moreRows = tests.length - shown.length;
  const rows = shown.map((t, i) => {
    const q = t.request, r = t.response;
    const body = r?.body !== undefined ? `<pre>${esc(shorten(r.body, 220))}</pre>` : r?.text ? `<div class=w>${esc(r.text)}</div>` : '';
    const result = t.status === 'pass' && !t.notes.length ? '<span class="b ok">PASS</span>' : t.status === 'skipped' ? '<span class="b sk">SKIPPED</span>'
      : t.notes.map(n => `<span class="b ${n.severity}">${t.status === 'pass' ? 'NOTE' : 'FAIL'} · ${n.severity}</span><div class=w>${esc(n.message)}</div>`).join('') || '<span class="b major">FAIL</span>';
    return `<tr class="${t.status === 'fail' ? 'f' : ''}"><td>${i + 1}</td><td><b>${esc(t.name)}</b>${(t.count ?? 1) > 1 ? ` <i>(×${t.count})</i>` : ''}<div class=w>${esc(t.what)}</div></td>
<td>${q ? `<code>${esc(q.method)} ${esc(shorten(q.url, 90))}</code>${q.who ? `<div class=w>as ${esc(q.who)}</div>` : ''}${q.body ? `<div class=w>body: <code>${esc(shorten(q.body, 120))}</code></div>` : ''}` : '—'}</td>
<td>${r?.status !== undefined ? `<b>${esc(r.status)}</b> ` : ''}${r?.ms !== undefined ? `<span class=w>${esc(r.ms)} ms</span>` : ''}${body}</td><td>${result}</td></tr>`;
  }).join('');
  return `<!doctype html><html lang="en"><meta charset=utf-8><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>TestPilot ${esc(meta.kind)} test report</title><style>
body{font:12px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#1d2433;margin:28px} h1{margin:0 0 4px;font-size:22px} h2{font-size:16px;margin:18px 0 8px} .m{color:#667085}
.s{display:flex;flex-wrap:wrap;gap:10px;margin:14px 0}.s div{border:2px solid #1d2433;border-radius:8px;padding:8px 14px}.s b{font-size:20px;display:block}
table{border-collapse:collapse;width:100%} th,td{border:1px solid #d0d5dd;padding:6px;vertical-align:top;text-align:left;word-break:break-word} th{background:${meta.brand?.color ?? '#1d2433'};color:#fff}
tr.f td{background:#fff5f5} pre{white-space:pre-wrap;word-break:break-all;margin:4px 0 0;font-size:10.5px;background:#f6f7fb;padding:4px} code{font-size:11px}
.w{color:#475467;font-size:11px} .b{display:inline-block;padding:1px 7px;border-radius:6px;font-weight:700;font-size:10.5px;border:1px solid #1d2433;margin-top:2px}
.critical{background:#ffb4a2}.major{background:#ffd6a5}.minor{background:#fdffb6}.info{background:#bde0fe}.ok{background:#caffbf}.sk{background:#e4e7ec} li{margin:3px 0} tr{page-break-inside:avoid}
.wm{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%) rotate(-30deg);font:800 110px/1 system-ui,sans-serif;color:rgba(79,70,229,.07);letter-spacing:6px;white-space:nowrap;pointer-events:none;z-index:9}
.wm small{display:block;font-size:26px;letter-spacing:10px;text-align:center;margin-top:6px}
@media screen{.wm{position:fixed}}</style>
<div class=wm aria-hidden=true>${esc(meta.brand?.watermark ?? 'TestPilot')}<small>CONFIDENTIAL · TEST REPORT</small></div>
<h1>${esc(meta.brand?.name ? meta.brand.name + ' · ' : '')}TestPilot — ${esc(meta.kind)} test report</h1><div class=m>Target: ${esc(meta.title ? meta.title + ' · ' : '')}${esc(meta.target)}${meta.mode ? ' · Mode: ' + esc(meta.mode) : ''}${meta.who ? ' · Identities: ' + esc(meta.who) : ''} · Run ${esc(meta.runId.slice(0, 8))} · ${esc(meta.when)}</div>
<div class=s>${stats.map(([l, v, c]) => `<div><b${c ? ` style="color:${c}"` : ''}>${esc(v)}</b>${esc(l)}</div>`).join('')}</div>
${meta.verdict ? `<p><b>Verdict:</b> <span class="b ${meta.verdict === 'pass' ? 'ok' : 'major'}">${esc(meta.verdict === 'pass' ? 'PASS · no regressions' : meta.verdict === 'regressions' ? 'REGRESSIONS' : meta.verdict.toUpperCase())}</span></p>` : ''}
${meta.diffs?.length ? `<h2>Compared with the baseline</h2><table><thead><tr><th>What</th><th>Kind</th><th>Status</th><th>Changed</th></tr></thead><tbody>${meta.diffs.slice(0, 300).map(d => `<tr class="${d.status === 'changed' || d.status === 'new' || d.status === 'worse' ? 'f' : ''}"><td><code>${esc(d.key)}</code></td><td>${esc(d.kind)}</td><td>${esc(d.status)}</td><td>${d.ratio != null ? esc((Number(d.ratio) * 100).toFixed(2) + '% pixels') : ''}</td></tr>`).join('')}</tbody></table>` : ''}
<h2>Issues found</h2>${sorted.length ? `<ul>${sorted.map(f => `<li><span class="b ${esc(f.severity)}">${esc(f.severity)}</span> <b>${esc(f.type)}</b> — ${esc(f.message.slice(0, 600))}</li>`).join('')}</ul>${moreIssues ? `<p class=m>…and ${moreIssues} more issue(s): see the run page in TestPilot.</p>` : ''}` : '<p class=m>None.</p>'}
<h2>All tests</h2><table><thead><tr><th>#</th><th>Test name · what it does</th><th>Request</th><th>Response received</th><th>Result</th></tr></thead><tbody>${rows}</tbody></table>${moreRows ? `<p class=m>…and ${moreRows} more test(s) not shown (failed tests are listed first). See the run page in TestPilot.</p>` : ''}
<p class=m>Tokens, cookies and passwords are redacted. Response bodies are cut at 220 characters. Generated by TestPilot.</p></html>`;
}

/** Writes TestPilot-report.html and TestPilot-report.pdf into the run folder. Never throws (a report must not fail a run). */
export async function writeRunReport(outDir: string, meta: ReportMeta, tests: ReportTest[], issues: Array<{ severity: string; type: string; message: string }>): Promise<string[]> {
  if (!existsSync(outDir)) return [];   // nothing was written for this run (it never started a browser)
  const html = renderReport({ ...meta, brand: cleanBrand(meta.brand) }, tests, issues), files: string[] = [];
  try { const f = join(outDir, 'TestPilot-report.html'); await writeFile(f, html, { mode: 0o600 }); files.push(f); } catch (e: any) { incr('report_html_failed'); console.error(`[testpilot] report html failed: ${e?.message ?? e}`); return files; }
  let browser: Awaited<ReturnType<typeof launchBrowser>>['browser'] | undefined;
  try {
    browser = (await launchBrowser()).browser;
    const ctx = await browser.newContext({ javaScriptEnabled: false, offline: true });
    await ctx.route('**/*', r => r.abort());
    const page = await ctx.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 30_000 });
    const f = join(outDir, 'TestPilot-report.pdf');
    await page.pdf({ path: f, format: 'A4', landscape: true, printBackground: true, margin: { top: '10mm', bottom: '12mm', left: '8mm', right: '8mm' },
      displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#667085">TestPilot report · page <span class="pageNumber"></span> of <span class="totalPages"></span></div>' });
    files.push(f);
  } catch (e: any) { incr('report_pdf_failed'); console.error(`[testpilot] report pdf failed: ${e?.message ?? e}`); }
  finally { await browser?.close().catch(() => {}); }
  return files;
}
