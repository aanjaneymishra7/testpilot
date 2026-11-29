/**
 * End-to-end smoke test against a RUNNING TestPilot (started with scripts/dev-start.sh). Plain HTTP, like a real user:
 * sign up → confirm email (link read from the server log) → log in → org → project → run → baseline → run again → pass
 * → API key → CI script → plan page. It also starts a tiny local website to test.
 *   node --import tsx scripts/smoke.ts http://localhost:4000 /path/to/server.log
 * Exit 0 = everything worked.
 */
import http from 'node:http'; import { readFileSync } from 'node:fs'; import { spawn } from 'node:child_process';

const [base = 'http://localhost:4000', logFile = 'server.log'] = process.argv.slice(2);
let cookie = '', csrf = '';
const step = (m: string) => console.log('✔ ' + m);
const fail = (m: string): never => { console.error('✘ ' + m); process.exit(1); };
async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-csrf-token': csrf } : {}), origin: base, ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const text = await r.text(); let json: any; try { json = JSON.parse(text); } catch { json = text; }
  const sc = r.headers.getSetCookie?.() ?? []; const s = sc.find(c => /^tp_session|^__Host-tp_session|session/i.test(c)); if (s) cookie = s.split(';')[0];
  return { status: r.status, json };
}
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

// a tiny site to test (port 4590): a home page and an about page
const site = http.createServer((q, s) => { s.setHeader('content-type', 'text/html');
  s.end(`<!doctype html><html lang="en"><head><title>Demo shop</title><meta name="viewport" content="width=device-width"></head><body><header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header><main><h1>${q.url === '/about' ? 'About us' : 'Demo shop'}</h1><p>Hello.</p></main></body></html>`); });
await new Promise<void>(r => site.listen(4590, '127.0.0.1', r));
try {
  const email = `smoke+${Date.now()}@example.com`, password = 'Smoke-test-password-123!';
  let r = await api('POST', '/auth/signup', { email, password }); if (r.status !== 202) fail(`signup: ${r.status} ${JSON.stringify(r.json)}`); step('signed up');
  let token: string | undefined;
  for (let i = 0; i < 20 && !token; i++) { await wait(250); token = readFileSync(logFile, 'utf8').match(new RegExp(`\\[mail to ${email.replace(/[+.]/g, '\\$&')}\\][\\s\\S]*?verify-email\\?token=([A-Za-z0-9_-]+)`))?.[1]; }
  if (!token) fail('no confirmation link in the server log');
  r = await api('POST', '/auth/verify-email', { token }); if (r.status !== 200) fail('verify: ' + r.status); step('email confirmed (link from the log)');
  r = await api('POST', '/auth/login', { email, password }); if (r.status !== 200) fail('login: ' + r.status + JSON.stringify(r.json)); csrf = r.json.csrfToken; step('logged in');
  r = await api('POST', '/orgs', { name: 'Smoke Org' }); const org = r.json.id ?? fail('org: ' + JSON.stringify(r.json)); step('org created');
  r = await api('POST', `/orgs/${org}/projects`, { name: 'Demo shop', config: { url: 'http://127.0.0.1:4590/', maxPages: 2 } });
  const pid = r.json.id ?? fail('project: ' + JSON.stringify(r.json)); step(`project created (accessibility on by default: ${JSON.stringify(r.json.config.a11y)})`);
  const runOnce = async (label: string) => {
    const s = await api('POST', `/orgs/${org}/projects/${pid}/runs`, {}); const id = s.json.id ?? fail('run: ' + JSON.stringify(s.json));
    for (let i = 0; i < 240; i++) { await wait(1000); const g = await api('GET', `/orgs/${org}/runs/${id}`); if (g.json.verdict && !['queued', 'running'].includes(g.json.status)) { step(`${label}: status ${g.json.status}, verdict ${g.json.verdict}, ${g.json.findings.length} finding(s)`); return g.json; } }
    return fail(label + ': run did not finish in 4 minutes (is the worker role running?)');
  };
  const first = await runOnce('first run'); if (first.verdict !== 'no-baseline') fail('first run should create the baseline');
  const second = await runOnce('second run'); if (second.verdict !== 'pass') fail('second run should pass against the baseline: ' + second.verdict);
  r = await api('POST', `/orgs/${org}/keys`, { name: 'ci' }); const key = r.json.key ?? r.json.token ?? r.json.secret ?? fail('key: ' + JSON.stringify(r.json)); step('API key created');
  const ci = await fetch(base + '/ci/testpilot-ci.mjs'); if (ci.status !== 200) fail('CI script not served'); step('CI script served at /ci/testpilot-ci.mjs');
  // async: the demo site lives in THIS process and must keep answering while the CI script waits
  const c = await new Promise<{ status: number | null; stdout: string; stderr: string }>(res => { const p = spawn(process.execPath, ['integrations/github-action/testpilot-ci.mjs', '--project', pid, '--timeout', '300'], { env: { ...process.env, TESTPILOT_URL: base, TESTPILOT_KEY: key } });
    let stdout = '', stderr = ''; p.stdout.on('data', d => stdout += d); p.stderr.on('data', d => stderr += d); p.on('close', status => res({ status, stdout, stderr })); });
  if (c.status !== 0) fail(`CI script exit ${c.status}: ${c.stdout}${c.stderr}`); step('CI script: exit 0 (' + c.stdout.trim().split('\n').pop() + ')');
  r = await api('GET', `/orgs/${org}/plan`); if (r.json.plan !== 'free' || r.json.usage.runs < 3) fail('plan page: ' + JSON.stringify(r.json)); step(`plan: ${r.json.plan}, ${r.json.usage.runs} runs and ${r.json.usage.screenshots} screenshots this month`);
  r = await api('GET', '/app'); if (r.status !== 200) fail('dashboard not served'); step('dashboard served at /app');
  console.log('\nSMOKE TEST PASSED');
} finally { site.close(); }
