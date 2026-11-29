// Stage 1: full web run (every check on, with login) against MegaShop, through the real platform + worker + Chrome.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { platform } from '../helpers/platform.ts';
import { Worker } from '../../src/runs/worker.ts';
import { inProcessExecutor } from '../../src/runs/executors.ts';
const PORT = 7700, SITE = `http://127.0.0.1:${PORT}`;
const site = spawn('node', ['test/stress/site.mjs'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 700));
const t = await platform({ allowPrivateTargets: true } as any);
const out: any = {};
try {
  const u = await t.user('qa@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Stress' })).json().id;
  const config = { url: SITE + '/', maxPages: 30, performance: true, seo: true, contentChecks: true, securityChecks: true, formChecks: true, learnApi: true,
    a11y: { level: 'AA' }, auth: { loginUrl: SITE + '/login', identifier: 'qa@megashop.test', password: 'Secret123!', otp: 'none', successUrlPattern: '/account' } };
  const pr = await t.as(u).post(`/orgs/${org}/projects`, { name: 'MegaShop', config }); out.project = pr.statusCode; if (pr.statusCode >= 300) throw new Error('project: ' + pr.body);
  const pid = pr.json().id;
  const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
  const t0 = Date.now(); const rr = await t.as(u).post(`/orgs/${org}/projects/${pid}/runs`, {}); if (rr.statusCode >= 300) throw new Error('run: ' + rr.body);
  const runId = rr.json().id; await w.runOnce(); out.seconds = (Date.now() - t0) / 1000;
  const run = (await t.as(u).get(`/orgs/${org}/runs/${runId}`)).json();
  out.run = { status: run.status, error: run.error, verdict: run.verdict, summary: run.summary, keys: Object.keys(run) };
  out.findings = (run.findings ?? []).map((f: any) => `${f.severity}|${f.type}|${String(f.url ?? '').replace(SITE, '')}|${String(f.message).slice(0, 160)}`);
  out.files = (await t.db.query(`SELECT name FROM run_files WHERE run_id = $1`, [runId])).rows.map(r => r.name);
  out.hits = await (await fetch(SITE + '/__hits')).json();
  out.learned = (await t.db.query(`SELECT name, left(spec::text, 1500) s FROM api_specs WHERE org_id = $1`, [org]).catch(e => ({ rows: [{ err: e.message }] }))).rows;
  out.ids = { org, pid, runId };
} catch (e: any) { out.crash = String(e?.stack ?? e); }
finally { writeFileSync('/tmp/stress-stage1.json', JSON.stringify(out, null, 1)); await t.app.close(); site.kill(); process.exit(0); }
