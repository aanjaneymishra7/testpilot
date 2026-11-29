#!/usr/bin/env node
// TestPilot CI: start a project run, wait for the verdict, set the exit code. No dependencies (Node 18+).
//   TESTPILOT_URL=https://app.example.com TESTPILOT_KEY=tp_live_... node testpilot-ci.mjs --project <id> [--url <preview url>] [--timeout 900]
// Exit codes: 0 pass (or first run: baseline created), 1 regressions, 2 run failed / error / timeout.
const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const base = (process.env.TESTPILOT_URL || '').replace(/\/+$/, ''); const key = process.env.TESTPILOT_KEY || '';
const fail = (m, code = 2) => { console.error(`testpilot: ${m}`); process.exit(code); };
if (!base || !key) fail('set TESTPILOT_URL and TESTPILOT_KEY (an API key from your organisation)');
if (!/^[0-9a-f-]{36}$/.test(args.project || '')) fail('--project <project id> is required');
const api = async (method, path, body) => {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) fail(`${method} ${path} -> ${r.status} ${j.message || j.error || ''}`);
  return j;
};
const deadline = Date.now() + (Number(args.timeout) || 900) * 1000;
const started = await api('POST', `/v1/projects/${args.project}/runs`, args.url ? { url: args.url } : undefined);
if (started.skipped) console.log(`note: ${started.skipped.join(', ')} skipped (${started.skippedReason})`);
let run;
const pending = r => ['queued', 'running'].includes(r.status) || (r.project_id && !r.verdict && !['error', 'cancelled'].includes(r.status));
for (;;) {
  const t0 = Date.now(); run = await api('GET', `/v1/runs/${started.id}?wait=60`);
  if (!pending(run) || Date.now() >= deadline) break;
  if (Date.now() - t0 < 2000) await new Promise(r => setTimeout(r, 2000));   // server answered at once (busy): back off
}
const link = `${base}/app/orgs/${run.org_id ?? ''}`.replace(/\/app\/orgs\/$/, '/app');
console.log(`run ${run.id}: status ${run.status}, verdict ${run.verdict ?? 'none'}, ${run.findings?.length ?? 0} findings`);
if (pending(run)) fail('timed out waiting for the run');
if (run.status === 'error' || run.status === 'cancelled') fail(`run ${run.status}: ${run.error || ''}`);
const failedSteps = (run.summary?.journey ?? []).filter(s => s.status === 'failed' || s.status === 'error');
for (const s of failedSteps.slice(0, 10)) console.log(`instructions step ${s.n} ${s.status === 'failed' ? 'FAILED' : "couldn't run"}: ${String(s.text).slice(0, 120)} — ${String(s.reason ?? '').slice(0, 160)}`);
if (run.verdict === 'regressions') { console.log(`regressions found: review them in TestPilot (${link})`); process.exit(1); }
if (run.verdict === 'no-baseline' && run.config?.untrusted) fail('nothing was compared: this untrusted (fork/preview) run cannot create a baseline. Run the project on a trusted branch first.');
console.log(run.verdict === 'no-baseline' ? 'first run: baseline created' : 'no regressions'); process.exit(0);
