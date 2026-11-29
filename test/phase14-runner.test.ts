import { test } from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './helpers/platform.js';
import { needsPg } from './helpers/pg.js';
import { learnSpec } from '../src/api-testing/learn.js';

test('learnSpec: same-origin API shapes only; never values, tokens or ids', () => {
  const j = { 'content-type': 'application/json' };
  const s = JSON.stringify(learnSpec('https://a.test/', [
    { method: 'GET', url: 'https://a.test/api/users/123456?q=alice@x.io', headers: { authorization: 'Bearer SEKRET' }, status: 200, responseHeaders: j, responseSample: '{"email":"alice@x.io","n":3}' },
    { method: 'POST', url: 'https://a.test/api/login', headers: j, postData: '{"password":"hunter2"}', status: 401, responseHeaders: j },
    { method: 'GET', url: 'https://evil.test/api/evilonly', headers: {}, status: 200, responseHeaders: j },
    { method: 'GET', url: 'https://a.test/app.js', headers: {}, status: 200 },
  ] as any)!.spec);
  for (const bad of ['alice', 'SEKRET', 'hunter2', '123456', 'evilonly', 'app.js']) assert.ok(!s.includes(bad), bad);
  assert.ok(s.includes('/api/users/{id}') && s.includes('"password"') && s.includes('"email"') && s.includes('"integer"'));
  assert.equal(learnSpec('https://a.test/', []), null);
});

test('runner API: token auth, own-org claim only, fencing, validated results', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: false } as any);
  try {
    const u = await t.user('o@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://10.0.0.5/', maxPages: 1, selfHosted: true } })).json();
    assert.equal((await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).statusCode, 400, 'needs a runner first');
    const mem = await t.user('m@x.io'); await t.db.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,'member')`, [org, mem.id]);
    assert.equal((await t.as(mem).post(`/orgs/${org}/runners`, { name: 'r' })).statusCode, 403);
    const rn = (await t.as(u).post(`/orgs/${org}/runners`, { name: 'lab 1' })).json(); assert.match(rn.token, /^tp_runner_/);
    assert.ok(!JSON.stringify((await t.as(u).get(`/orgs/${org}/runners`)).json()).includes(rn.token), 'token shown once');
    const run = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).json().id; assert.ok(run, 'private target allowed for self-hosted');

    const u2 = await t.user('z@x.io'); const org2 = (await t.as(u2).post('/orgs', { name: 'Z' })).json().id;
    const other = (await t.as(u2).post(`/orgs/${org2}/runners`, { name: 'x' })).json().token;
    const R = (tok: string, url: string, body: any = {}) => t.app.inject({ method: 'POST', url, payload: body, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' } });
    assert.equal((await R('tp_runner_' + 'A'.repeat(32), '/runner/v1/claim')).statusCode, 401);
    assert.equal((await R(other, '/runner/v1/claim')).statusCode, 204, 'other org sees nothing');
    const job = (await R(rn.token, '/runner/v1/claim')).json(); assert.equal(job.id, run);
    assert.equal((await R(rn.token, '/runner/v1/claim')).statusCode, 204);
    const twin = (await t.as(u).post(`/orgs/${org}/runners`, { name: 'lab 2' })).json().token;
    assert.equal((await R(twin, `/runner/v1/runs/${run}/heartbeat`, { attempts: job.attempts })).statusCode, 409, 'same org, other runner');
    assert.equal((await R(other, `/runner/v1/runs/${run}/finish`, { attempts: job.attempts, status: 'passed' })).statusCode, 409);
    assert.equal((await R(rn.token, `/runner/v1/runs/${run}/heartbeat`, { attempts: job.attempts + 1 })).statusCode, 409, 'stale attempt fenced');
    assert.equal((await R(rn.token, `/runner/v1/runs/${run}/heartbeat`, { attempts: job.attempts })).json().cancel, false);
    const fin = await R(rn.token, `/runner/v1/runs/${run}/finish`, { attempts: job.attempts, status: 'pwned', findings: [{ severity: 'major', type: 'console', message: 'ok' }, { severity: 'nuke', type: 'x', message: 'bad' }, { severity: 'minor', type: 'a b;', message: 'bad' }] });
    assert.equal(fin.statusCode, 200);
    const row = (await t.db.query(`SELECT status, secrets_enc FROM runs WHERE id = $1`, [run])).rows[0];
    assert.equal(row.status, 'error', 'unknown status → error'); assert.equal(row.secrets_enc, null);
    assert.deepEqual((await t.db.query(`SELECT message FROM findings WHERE run_id = $1`, [run])).rows.map(r => r.message), ['ok']);
    assert.equal((await R(rn.token, `/runner/v1/runs/${run}/finish`, { attempts: job.attempts, status: 'passed' })).statusCode, 409, 'finished once');
    assert.equal((await t.as(u).del(`/orgs/${org}/runners/${rn.id}`)).statusCode, 204);
    assert.equal((await R(rn.token, '/runner/v1/claim')).statusCode, 401, 'deleted runner rejected');
  } finally { await t.app.close(); }
});
