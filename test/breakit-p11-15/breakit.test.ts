import { test } from 'node:test'; import assert from 'node:assert/strict';
import { needsPg } from '../helpers/pg.js';
import { platform } from '../helpers/platform.js';
import { AlwaysOn } from '../../src/alwayson/service.js';
import { learnSpec } from '../../src/api-testing/learn.js';

async function setup(allowPrivateTargets = true) {
  const t = await platform({ allowPrivateTargets } as any);
  const u = await t.user('bo@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  return { t, u, org };
}

test('BREAK alerts: "test alert" endpoint has no rate limit (owner can mail-bomb any address via our mailer)', needsPg, async () => {
  const { t, u, org } = await setup();
  try {
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6899/', maxPages: 1 } })).json();
    const base = `/orgs/${org}/projects/${p.id}`;
    const ch = (await t.as(u).post(base + '/alerts', { kind: 'email', target: 'victim@example.com' })).json();
    let ok = 0; for (let i = 0; i < 50; i++) if ((await t.as(u).post(`${base}/alerts/${ch.id}/test`)).statusCode === 202) ok++;
    const queued = (await t.db.query(`SELECT count(*)::int n FROM alert_outbox WHERE channel_id = $1`, [ch.id])).rows[0].n;
    assert.ok(queued <= 5, `${ok} test alerts accepted, ${queued} emails queued to an unverified address`);
  } finally { await t.app.close(); }
});

test('BREAK schedules: keep starting runs as a creator who has left the org', needsPg, async () => {
  const { t, u, org } = await setup();
  try {
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6899/', maxPages: 1 } })).json();
    assert.equal((await t.as(u).put(`/orgs/${org}/projects/${p.id}/schedule`, { everyMinutes: 60 })).statusCode, 200);
    const o2 = await t.user('o2@x.io'); await t.db.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'owner')`, [org, o2.id]);
    await t.db.query(`DELETE FROM memberships WHERE org_id = $1 AND user_id = $2`, [org, u.id]);   // creator removed
    await t.db.query(`UPDATE project_schedules SET next_at = now() - interval '1 minute'`);
    const ao = new AlwaysOn(t.db, t.secretBox, { appUrl: 'https://tp.test' });
    const actors: Array<string | undefined> = []; await ao.runDueSchedules(async (_o, _p, a) => { actors.push(a.userId); });
    const members = (await t.db.query(`SELECT user_id FROM memberships WHERE org_id = $1`, [org])).rows.map(r => r.user_id);
    assert.ok(actors.every(a => !a || members.includes(a)), `scheduled run started as non-member ${actors}`);
  } finally { await t.app.close(); }
});

test('BREAK learnSpec: values in path segments (emails, short tokens) are copied into the spec', () => {
  const j = { 'content-type': 'application/json' };
  const s = JSON.stringify(learnSpec('https://a.test/', [
    { method: 'GET', url: 'https://a.test/api/users/alice@corp.io/orders', headers: {}, status: 200, responseHeaders: j },
    { method: 'GET', url: 'https://a.test/api/reset/Xk9pQ2SEKRET', headers: {}, status: 200, responseHeaders: j },
  ] as any)!.spec);
  for (const bad of ['alice@corp.io', 'Xk9pQ2SEKRET']) assert.ok(!s.includes(bad), `spec contains value ${bad}`);
});

test('BREAK runner: a failed self-hosted run never queues alerts (finish skips onFinished/reportRun)', needsPg, async () => {
  const { t, u, org } = await setup(false);
  try {
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://10.0.0.5/', maxPages: 1, selfHosted: true } })).json();
    await t.as(u).post(`/orgs/${org}/projects/${p.id}/alerts`, { kind: 'email', target: 'ops@example.com' });
    const rn = (await t.as(u).post(`/orgs/${org}/runners`, { name: 'r' })).json();
    const run = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).json().id; assert.ok(run);
    const R = (url: string, body: any = {}) => t.app.inject({ method: 'POST', url, payload: body, headers: { authorization: 'Bearer ' + rn.token, 'content-type': 'application/json' } });
    const job = (await R('/runner/v1/claim')).json();
    assert.equal((await R(`/runner/v1/runs/${run}/finish`, { attempts: job.attempts, status: 'failed', findings: [{ severity: 'critical', type: 'http-error', message: 'down' }] })).statusCode, 200);
    await new Promise(r => setTimeout(r, 300));
    const n = (await t.db.query(`SELECT count(*)::int n FROM alert_outbox WHERE org_id = $1`, [org])).rows[0].n;
    assert.ok(n > 0, 'failing self-hosted run produced no alert');
  } finally { await t.app.close(); }
});
