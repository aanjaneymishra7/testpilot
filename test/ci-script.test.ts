/** Phase 3 step 6: the CI script's exit codes against a real platform (verdicts set as a worker would). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';

const script = 'integrations/github-action/testpilot-ci.mjs';
const runCli = (env: Record<string, string>, args: string[]) => new Promise<{ code: number | null; out: string }>(res => {
  const p = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH!, ...env } }); let out = '';
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d); p.on('exit', code => res({ code, out }));
});

test('exit codes: pass/no-baseline 0, regressions 1, error / bad input 2; preview URL passed through', needsPg, async () => {
  const guard = { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] };
  const t = await platform({ appUrl: 'http://127.0.0.1:4991', guard, domainDeps: { guard } } as any); await t.app.listen({ port: 4991, host: '127.0.0.1' });
  try {
    const u = await t.user('ci@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
    const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'ci' })).json().key;
    const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'P',$2) returning id`, [org, { url: 'https://shop.test/', maxPages: 1 }])).rows[0].id;
    const env = { TESTPILOT_URL: 'http://127.0.0.1:4991', TESTPILOT_KEY: key };
    // a fake worker: finishes each new run with the next outcome
    const outcomes = [['passed', 'pass'], ['failed', 'regressions'], ['error', null], ['passed', 'no-baseline']];
    let i = 0; const timer = setInterval(async () => {
      const r = (await t.db.query(`select id from runs where status = 'queued' order by created_at limit 1`)).rows[0]; if (!r || i >= outcomes.length) return;
      const [status, verdict] = outcomes[i++];
      await t.db.query(`update runs set status = $2, verdict = $3, finished_at = now(), secrets_enc = null, error = $4 where id = $1`, [r.id, status, verdict, status === 'error' ? 'worker crashed' : null]);
    }, 300);
    try {
      const codes = [];
      for (let k = 0; k < 4; k++) codes.push((await runCli(env, ['--project', pid, ...(k === 0 ? ['--url', 'https://pr-1.preview.test/'] : [])])).code);
      assert.deepEqual(codes, [0, 1, 2, 0]);
      // the test clock is frozen, so all four runs share created_at: check by content, not by order
      const urls = (await t.db.query(`select target_url, count(*)::int n from runs group by 1 order by 1`)).rows.map((r: any) => [r.target_url, r.n]);
      assert.deepEqual(urls, [['https://pr-1.preview.test/', 1], ['https://shop.test/', 3]], 'only the run given --url tested the preview');
    } finally { clearInterval(timer); }
    assert.equal((await runCli({}, ['--project', pid])).code, 2);
    assert.equal((await runCli(env, ['--project', 'nope'])).code, 2);
    const bad = await runCli({ ...env, TESTPILOT_KEY: 'tp_live_' + 'A'.repeat(49) }, ['--project', pid]); assert.equal(bad.code, 2); assert.ok(!bad.out.includes('AAAAAAAA'), 'key not echoed');
  } finally { await t.app.close(); }
});

test('race: a project run that finished but has no verdict yet is NOT reported as passing', needsPg, async () => {
  const t = await platform({ appUrl: 'http://127.0.0.1:4992', guard: { lookupFn: async () => ['127.0.0.2'], treatAsPublic: ['127.0.0.2'] } } as any); await t.app.listen({ port: 4992, host: '127.0.0.1' });
  try {
    const u = await t.user('race@x.io'); const org = (await t.as(u).post('/orgs', { name: 'A' })).json().id;
    const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'ci' })).json().key;
    const pid = (await t.db.query(`insert into projects (org_id, name, config) values ($1,'P',$2) returning id`, [org, { url: 'https://shop.test/', maxPages: 1 }])).rows[0].id;
    const timer = setInterval(async () => {
      const r = (await t.db.query(`select id from runs where status = 'queued' limit 1`)).rows[0]; if (!r) return; clearInterval(timer);
      await t.db.query(`update runs set status = 'passed', finished_at = now(), secrets_enc = null where id = $1`, [r.id]);           // results stored...
      setTimeout(() => t.db.query(`update runs set verdict = 'regressions' where id = $1`, [r.id]), 2500);                          // ...verdict comes later
    }, 200);
    const res = await runCli({ TESTPILOT_URL: 'http://127.0.0.1:4992', TESTPILOT_KEY: key }, ['--project', pid]);
    assert.equal(res.code, 1, res.out);
  } finally { await t.app.close(); }
});
