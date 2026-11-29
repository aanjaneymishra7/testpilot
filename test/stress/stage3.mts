// Stage 3: API testing (via API key), slow site, redirect-loop isolation, learned-spec content.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { platform } from '../helpers/platform.ts';
import { Worker } from '../../src/runs/worker.ts';
import { inProcessExecutor } from '../../src/runs/executors.ts';
const PORT = 7702, SITE = `http://127.0.0.1:${PORT}`;
const site = spawn('node', ['test/stress/site.mjs'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
const loopSite = http.createServer((q, s) => { if (q.url === '/l1') { s.writeHead(302, { location: '/l2' }); return s.end(); } if (q.url === '/l2') { s.writeHead(302, { location: '/l1' }); return s.end(); }
  s.writeHead(200, { 'content-type': 'text/html' }); s.end(`<!doctype html><title>x</title><h1>${q.url}</h1><a href="/l1">loop</a> <a href="/a">a</a> <a href="/b">b</a> <a href="/c">c</a>`); }).listen(7703, '127.0.0.1');
await new Promise(r => setTimeout(r, 700));
const ctl = (q: string) => fetch(`${SITE}/__ctl?${q}`);
const t = await platform({ allowPrivateTargets: true } as any);
const out: any = {}; const step = async (name: string, fn: () => Promise<any>) => { const t0 = Date.now(); try { out[name] = { ok: true, ...(await fn()) }; } catch (e: any) { out[name] = { ok: false, error: String(e?.stack ?? e).slice(0, 800) }; } out[name].sec = (Date.now() - t0) / 1000; };
const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true, apiGuard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] } as any, verifiedHosts: async () => [{ host: '127.0.0.1', includeSubdomains: false }], approve: async () => true });
const u = await t.user('qa@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Stress' })).json().id; const A = t.as(u);
const F = (r: any, base: string) => (r.findings ?? []).map((f: any) => `${f.severity}|${f.type}|${String(f.url ?? '').replace(base, '')}|${String(f.message).replace(/\s+/g, ' ').slice(0, 170)}`);
const runP = async (pid: string) => { const r = await A.post(`/orgs/${org}/projects/${pid}/runs`, {}); if (r.statusCode >= 300) throw new Error(r.body); await w.runOnce(); return (await A.get(`/orgs/${org}/runs/${r.json().id}`)).json(); };
try {
  await step('api', async () => {
    const key = (await A.post(`/orgs/${org}/keys`, { name: 'ci' })).json(); const kh = { authorization: 'Bearer ' + (key.key ?? key.token), 'content-type': 'application/json' };
    const spec = await (await fetch(SITE + '/openapi.json')).text();
    const s = await t.app.inject({ method: 'POST', url: '/v1/api-specs', headers: kh, payload: { name: 'MegaShop', spec } }); if (s.statusCode >= 300) throw new Error('spec ' + s.statusCode + s.body);
    const ro = process.env.RO === '1'; if (!ro) await t.db.query(`INSERT INTO domains (org_id, host, token, method, verified_at) VALUES ($1, '127.0.0.1', $2, 'dns', now())`, [org, 'x'.repeat(40)]);
    const body = { kind: 'api', url: SITE, specId: s.json().id, aggressive: !ro, allowDelete: !ro,
      identities: [{ name: 'user', kind: 'login', value: JSON.stringify({ url: '/api/token', body: { username: 'api', password: 'pw' }, tokenPath: 'access_token' }) }, { name: 'anon', kind: 'none' }] };
    const r = await t.app.inject({ method: 'POST', url: '/v1/runs', headers: kh, payload: body }); if (r.statusCode >= 300) throw new Error('run ' + r.statusCode + r.body);
    await w.runOnce(); const run = (await A.get(`/orgs/${org}/runs/${r.json().id}`)).json();
    const files = (await t.db.query(`SELECT name FROM run_files WHERE run_id = $1`, [run.id])).rows.map(x => x.name);
    const af = files.includes('api-findings.json') ? (await import('node:fs')).readFileSync(`${t.outRoot}/${run.id}/api-findings.json`, 'utf8').slice(0, 3000) : '';
    const md = files.includes('api-report.md') ? (await import('node:fs')).readFileSync(`${t.outRoot}/${run.id}/api-report.md`, 'utf8').slice(0, 3500) : '';
    return { af, md, status: run.status, error: run.error, summary: JSON.stringify(run.summary).slice(0, 400), files, findings: F(run, SITE), hits: (await (await fetch(SITE + '/__hits')).json()).filter((h: string) => h.includes('/api')).length };
  });
} finally { writeFileSync('/tmp/stress-stage3.json', JSON.stringify(out, null, 1)); await t.app.close(); site.kill(); loopSite.close(); process.exit(0); }
