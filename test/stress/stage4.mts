// Stage 4: everything on, aggressive (verified domain), against MegaShop with hacking targets. Web + mobile devices + regression + API.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { platform } from '../helpers/platform.ts';
import { Worker } from '../../src/runs/worker.ts';
import { inProcessExecutor } from '../../src/runs/executors.ts';
const PORT = 7704, SITE = `http://127.0.0.1:${PORT}`;
const site = spawn('node', ['test/stress/site.mjs'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 700));
const ctl = (q: string) => fetch(`${SITE}/__ctl?${q}`);
const t = await platform({ allowPrivateTargets: true } as any);
const out: any = {}; const ONLY = process.env.STEPS?.split(','); const step = async (name: string, fn: () => Promise<any>) => { if (ONLY && !ONLY.includes(name)) return; const t0 = Date.now(); try { out[name] = { ok: true, ...(await fn()) }; } catch (e: any) { out[name] = { ok: false, error: String(e?.stack ?? e).slice(0, 800) }; } out[name].sec = (Date.now() - t0) / 1000; };
const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true, apiGuard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] } as any,
  verifiedHosts: async () => [{ host: '127.0.0.1', includeSubdomains: false }], approve: async () => true });
const u = await t.user('qa@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Stress' })).json().id; const A = t.as(u);
await t.db.query(`INSERT INTO domains (org_id, host, token, method, verified_at) VALUES ($1, '127.0.0.1', $2, 'dns', now())`, [org, 'x'.repeat(40)]);
await t.db.query(`UPDATE orgs SET plan = 'business' WHERE id = $1`, [org]).catch(() => {});
const F = (r: any) => (r.findings ?? []).map((f: any) => `${f.severity}|${f.type}|${String(f.url ?? '').replace(SITE, '')}|${String(f.message).replace(/\s+/g, ' ').slice(0, 190)}`);
const runP = async (pid: string) => { const r = await A.post(`/orgs/${org}/projects/${pid}/runs`, {}); if (r.statusCode >= 300) throw new Error(r.statusCode + ' ' + r.body); await w.runOnce(); return (await A.get(`/orgs/${org}/runs/${r.json().id}`)).json(); };
try {
  let pid = process.env.STEPS ? (await A.post(`/orgs/${org}/projects`, { name: 'R', config: { url: SITE + '/', maxPages: 2 } })).json().id : '';
  await step('web', async () => {
    const config = { url: SITE + '/', maxPages: 40, aggressive: true, formValidation: true, performance: true, seo: true, contentChecks: true, securityChecks: true, learnApi: true,
      a11y: { level: 'AA' }, auth: { loginUrl: SITE + '/login', identifier: 'qa@megashop.test', password: 'Secret123!', otp: 'none', successUrlPattern: '/account' } };
    const pr = await A.post(`/orgs/${org}/projects`, { name: 'MegaShop', config }); if (pr.statusCode >= 300) throw new Error(pr.body); pid = pr.json().id;
    const r = await runP(pid); return { status: r.status, error: r.error, pages: r.summary?.pagesVisited?.length, findings: F(r) };
  });
  await step('spa', async () => { const p = (await A.post(`/orgs/${org}/projects`, { name: 'Spa', config: { url: SITE + '/app', maxPages: 14, contentChecks: true, securityChecks: true } })).json(); const r = await runP(p.id);
    return { status: r.status, pages: r.summary?.pagesVisited, findings: F(r).filter((f: string) => /content|redirect/i.test(f)) }; });
  await step('regression', async () => { await ctl('visual=1'); const r = await runP(pid); await ctl('visual=0');
    const d = (await A.get(`/orgs/${org}/runs/${r.id}/diffs`)).json(); return { verdict: r.verdict, changed: (Array.isArray(d) ? d : d.diffs ?? []).filter((x: any) => x.status !== 'unchanged').map((x: any) => x.kind + ':' + x.key + ':' + x.status).slice(0, 15) }; });
  await step('mobile', async () => {
    const p = (await A.post(`/orgs/${org}/projects`, { name: 'Mobile', config: { url: SITE + '/', maxPages: 3, visual: { devices: [{ id: 'iphone-se', orientations: ['portrait'] }, { id: 'pixel-8', orientations: ['portrait'] }] } } })).json();
    if (!p.id) throw new Error(JSON.stringify(p));
    const r = await runP(p.id); const files = (await t.db.query(`SELECT name FROM run_files WHERE run_id = $1`, [r.id])).rows.map(x => x.name);
    return { status: r.status, error: r.error, shots: files.filter(f => f.startsWith('visual/')).length, findings: F(r).filter((f: string) => /mobile|viewport|tap|overflow|device/i.test(f)).slice(0, 10) };
  });
  await step('api', async () => {
    const key = (await A.post(`/orgs/${org}/keys`, { name: 'ci' })).json(); const kh = { authorization: 'Bearer ' + (key.key ?? key.token), 'content-type': 'application/json' };
    const spec = await (await fetch(SITE + '/openapi.json')).text();
    const s = await t.app.inject({ method: 'POST', url: '/v1/api-specs', headers: kh, payload: { name: 'MegaShop', spec } }); if (s.statusCode >= 300) throw new Error('spec ' + s.body);
    const login = (n: string, user: string) => ({ name: n, kind: 'login', value: JSON.stringify({ url: '/api/token', body: { username: user, password: 'pw' }, tokenPath: 'access_token' }) });
    const r = await t.app.inject({ method: 'POST', url: '/v1/runs', headers: kh, payload: { kind: 'api', url: SITE, specId: s.json().id, aggressive: true, allowDelete: true, rateLimitProbe: true, identities: [login('alice', 'api'), login('bob', 'api2')] } });
    if (r.statusCode >= 300) throw new Error('run ' + r.body); await w.runOnce();
    const run = (await A.get(`/orgs/${org}/runs/${r.json().id}`)).json(); return { status: run.status, error: run.error, findings: F(run), items: await (await ctl('')).json() };
  });
} finally { writeFileSync('/tmp/stress-stage4.json', JSON.stringify(out, null, 1)); await t.app.close(); site.kill(); process.exit(0); }
