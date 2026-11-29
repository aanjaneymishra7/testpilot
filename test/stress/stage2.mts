// Stage 2: visual regression, report, learned API, API testing with login identity, uptime/alerts, concurrency + caps.
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { platform } from '../helpers/platform.ts';
import { Worker } from '../../src/runs/worker.ts';
import { inProcessExecutor } from '../../src/runs/executors.ts';
import { AlwaysOn } from '../../src/alwayson/service.ts';
const PORT = 7701, SITE = `http://127.0.0.1:${PORT}`;
const site = spawn('node', ['test/stress/site.mjs'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 700));
const ctl = (q: string) => fetch(`${SITE}/__ctl?${q}`);
const t = await platform({ allowPrivateTargets: true } as any);
const out: any = {}; const step = async (name: string, fn: () => Promise<any>) => { const t0 = Date.now(); try { out[name] = { ok: true, ...(await fn()) }; } catch (e: any) { out[name] = { ok: false, error: String(e?.stack ?? e).slice(0, 800) }; } out[name].sec = (Date.now() - t0) / 1000; };
const w = new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true });
const u = await t.user('qa@x.io'); const org = (await t.as(u).post('/orgs', { name: 'Stress' })).json().id;
const A = t.as(u);
const run = async (pid: string, body: any = {}) => { const r = await A.post(`/orgs/${org}/projects/${pid}/runs`, body); if (r.statusCode >= 300) throw new Error('run ' + r.statusCode + ' ' + r.body); await w.runOnce(); return (await A.get(`/orgs/${org}/runs/${r.json().id}`)).json(); };
let pid = '';
try {
  await step('visual', async () => {
    pid = (await A.post(`/orgs/${org}/projects`, { name: 'Vis', config: { url: SITE + '/products', maxPages: 2, learnApi: true } })).json().id;
    const r1 = await run(pid); await ctl('visual=1'); const r2 = await run(pid); await ctl('visual=0');
    const diffs = (await A.get(`/orgs/${org}/runs/${r2.id}/diffs`)).json();
    return { v1: r1.verdict, v2: r2.verdict, s2: r2.status, diffs: JSON.stringify(diffs).slice(0, 400), r2 };
  });
  await step('report', async () => {
    await A.put(`/orgs/${org}/branding`, { name: 'Acme QA', watermark: 'ACME-INTERNAL', color: '#112233' });
    const r = await run(pid); const files = (await t.db.query(`SELECT name FROM run_files WHERE run_id = $1`, [r.id])).rows.map(x => x.name);
    const html = files.find(f => /report.*\.html$/.test(f)); const body = html ? readFileSync(join(t.outRoot, r.id, html), 'utf8') : '';
    return { files: files.filter(f => !f.startsWith('visual/')), html, hasWatermark: body.includes('ACME-INTERNAL'), hasBrand: body.includes('#112233'), pdf: files.some(f => f.endsWith('.pdf')) };
  });
  await step('learned', async () => { const l = (await A.get(`/orgs/${org}/api-specs`)).json(); return { list: JSON.stringify(l).slice(0, 500) }; });
  await step('api', async () => {
    const spec = await (await fetch(SITE + '/openapi.json')).text();
    const s = await A.post(`/orgs/${org}/api-specs`, { name: 'MegaShop', spec }); if (s.statusCode >= 300) throw new Error('spec ' + s.body);
    const apid = (await A.post(`/orgs/${org}/projects`, { name: 'Api', config: { url: SITE + '/' } })).json().id;
    const r = await run(apid, { kind: 'api', url: SITE, specId: s.json().id, aggressive: true, allowDelete: true,
      identities: [{ name: 'user', kind: 'login', value: JSON.stringify({ url: '/api/token', body: { username: 'api', password: 'pw' }, tokenPath: 'access_token' }) }, { name: 'anon', kind: 'none' }] });
    return { status: r.status, error: r.error, findings: (r.findings ?? []).map((f: any) => `${f.severity}|${f.type}|${String(f.url ?? '').replace(SITE, '')}|${String(f.message).slice(0, 170)}`) };
  });
  await step('uptime', async () => {
    const ao = new AlwaysOn(t.db, t.secretBox, { appUrl: 'https://tp.test', guard: { allowPrivate: true } as any });
    const c = await A.post(`/orgs/${org}/projects/${pid}/alerts`, { kind: 'email', target: 'ops@x.io' });
    const up = await A.post(`/orgs/${org}/projects/${pid}/uptime`, { path: '/' }); if (up.statusCode >= 300) throw new Error('uptime ' + up.body);
    const tick = async () => { await t.db.query(`UPDATE uptime_checks SET next_at = now() - interval '1 second'`); await ao.runDueUptime(); };
    await tick(); await ctl('down=1'); await tick(); await tick(); await ctl('down=0'); await tick();
    const q = (await t.db.query(`SELECT payload->>'kind' k FROM alert_outbox ORDER BY id`)).rows.map(r => r.k);
    const badge = await A.post(`/orgs/${org}/projects/${pid}/badge`, {});
    return { channel: c.statusCode, alerts: q, badge: badge.statusCode };
  });
  await step('concurrency', async () => {
    const orgs: string[] = []; const users = [];
    for (let i = 0; i < 3; i++) { const uu = await t.user(`c${i}@x.io`); users.push(uu); const o = (await t.as(uu).post('/orgs', { name: 'C' + i })).json().id; orgs.push(o);
      const p = (await t.as(uu).post(`/orgs/${o}/projects`, { name: 'P', config: { url: SITE + '/products/' + (i + 1), maxPages: 2 } })).json().id;
      for (let k = 0; k < 4; k++) { const r = await t.as(uu).post(`/orgs/${o}/projects/${p}/runs`, {}); if (r.statusCode >= 300) throw new Error(r.body); } }
    const ws = Array.from({ length: 4 }, () => new Worker(t.db, t.secretBox, { executor: inProcessExecutor, outRoot: t.outRoot, allowPrivateTargets: true }));
    const t0 = Date.now(); ws.forEach(x => void x.loop(200)); let left = 99;
    while (Date.now() - t0 < 300_000) { left = (await t.db.query(`SELECT count(*)::int n FROM runs WHERE org_id = ANY($1) AND status IN ('queued','running')`, [orgs])).rows[0].n; if (!left) break; await new Promise(r => setTimeout(r, 1000)); }
    await Promise.all(ws.map(x => x.stop(10_000)));
    const st = (await t.db.query(`SELECT status, count(*)::int n FROM runs WHERE org_id = ANY($1) GROUP BY 1`, [orgs])).rows;
    // per-person cap: one user queues runs until refused
    const p0 = (await t.as(users[0]).get(`/orgs/${orgs[0]}/projects`)).json(); const pp = (p0.projects ?? p0)[0].id; const codes: number[] = [];
    for (let k = 0; k < 25; k++) codes.push((await t.as(users[0]).post(`/orgs/${orgs[0]}/projects/${pp}/runs`, {})).statusCode);
    return { drainedSec: (Date.now() - t0) / 1000, left, statuses: st, capCodes: codes.join(',') };
  });
  await step('slow-site', async () => { await ctl('slow=4000'); const p = (await A.post(`/orgs/${org}/projects`, { name: 'Slow', config: { url: SITE + '/products', maxPages: 3 } })).json().id; const r = await run(p); await ctl('slow=0'); return { status: r.status, error: r.error, pages: r.summary?.pagesVisited?.length, findings: (r.findings ?? []).slice(0, 5).map((f: any) => f.type + ':' + String(f.message).slice(0, 100)) }; });
} finally { delete out.visual?.r2; writeFileSync('/tmp/stress-stage2.json', JSON.stringify(out, null, 1)); await t.app.close(); site.kill(); process.exit(0); }
