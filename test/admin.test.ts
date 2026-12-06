/** SCOPE-12/14: super-admin area: who gets in, the audit log, suspensions (enforced everywhere), plan changes. Admins are separate accounts (SCOPE-14). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { Worker } from '../src/runs/worker.js';

const ADMIN = 'boss@testpilot.test';
const setup = async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const boss = await t.admin(ADMIN);
  const ann = await t.user('ann@x.io'); const annOrg = (await t.as(ann).post('/orgs', { name: 'Ann Co' })).json().id;
  const bob = await t.user('bob@x.io'); const bobOrg = (await t.as(bob).post('/orgs', { name: 'Bob Ltd' })).json().id;
  return { t, boss, ann, annOrg, bob, bobOrg };
};
const audit = async (t: any) => (await t.db.query(`select admin_email, action, target_kind, target_id::text, detail from admin_audit order by id`)).rows;
const ROUTES: Array<[string, string]> = [['GET', '/admin/api/overview'], ['GET', '/admin/api/users?q=a'], ['GET', '/admin/api/users/:u'], ['POST', '/admin/api/users/:u/suspend'],
  ['POST', '/admin/api/users/:u/unsuspend'], ['GET', '/admin/api/orgs?q=a'], ['GET', '/admin/api/orgs/:o'], ['POST', '/admin/api/orgs/:o/suspend'], ['POST', '/admin/api/orgs/:o/unsuspend'],
  ['POST', '/admin/api/orgs/:o/plan'], ['GET', '/admin/api/audit']];

test('only an admin session gets in; customers (even one with the admin\'s email), API keys and anonymous callers see 404 and nothing changes', needsPg, async () => {
  const { t, boss, ann, annOrg } = await setup();
  const key = (await t.as(ann).post(`/orgs/${annOrg}/keys`, { name: 'ci' })).json().key;
  const twin = await t.user(ADMIN);   // a CUSTOMER account with the same email as the admin: still just a customer
  const fill = (u: string) => u.replace(':u', ann.id).replace(':o', annOrg);
  for (const [m, u] of ROUTES) {
    const url = fill(u), body = { reason: 'testing access', plan: 'team' };
    const anon = await t.app.inject({ method: m as any, url, payload: m === 'POST' ? body : undefined, headers: m === 'POST' ? { 'content-type': 'application/json' } : {} });
    assert.equal(anon.statusCode, 404, `anonymous ${m} ${u}`);
    for (const who of [ann, twin]) {
      const user = m === 'GET' ? await t.as(who).get(url) : await t.as(who).post(url, body);
      assert.equal(user.statusCode, 404, `customer ${who.email} ${m} ${u}`);
    }
    const viaKey = await t.app.inject({ method: m as any, url, payload: m === 'POST' ? body : undefined, headers: { authorization: `Bearer ${key}`, ...(m === 'POST' ? { 'content-type': 'application/json' } : {}) } });
    assert.equal(viaKey.statusCode, 404, `API key ${m} ${u}`);
    // a customer cookie value replayed under the admin cookie name is not an admin session either
    const swapped = await t.app.inject({ method: m as any, url, payload: m === 'POST' ? body : undefined,
      headers: { cookie: 'tp_admin=' + ann.cookie.split('=')[1], 'x-admin-csrf': ann.csrf, ...(m === 'POST' ? { 'content-type': 'application/json' } : {}) } });
    assert.equal(swapped.statusCode, 404, `customer token as admin cookie ${m} ${u}`);
  }
  // an admin POST without (or with the wrong) admin CSRF token is refused
  const noCsrf = await t.app.inject({ method: 'POST', url: `/admin/api/users/${ann.id}/suspend`, payload: { reason: 'no csrf here' }, headers: { cookie: boss.cookie, 'content-type': 'application/json' } });
  assert.equal(noCsrf.statusCode, 403);
  const userCsrf = await t.app.inject({ method: 'POST', url: `/admin/api/users/${ann.id}/suspend`, payload: { reason: 'wrong csrf here' }, headers: { cookie: boss.cookie + '; ' + ann.cookie, 'x-csrf-token': ann.csrf, 'content-type': 'application/json' } });
  assert.equal(userCsrf.statusCode, 403, 'the customer CSRF token does not count');
  const cross = await t.app.inject({ method: 'POST', url: `/admin/api/users/${ann.id}/suspend`, payload: { reason: 'cross site post' }, headers: { cookie: boss.cookie, 'x-admin-csrf': boss.csrf, origin: 'https://evil.example', 'content-type': 'application/json' } });
  assert.equal(cross.statusCode, 403, 'foreign Origin');
  assert.equal((await t.db.query(`select count(*)::int n from users where suspended_at is not null`)).rows[0].n, 0);
  assert.deepEqual((await t.db.query(`select action from admin_audit where action not in ('admin_login', 'admin_change_password')`)).rows, [], 'nothing was logged or changed');
  // the admin is not a customer: no organisations, and the customer API doesn't know the admin session
  assert.equal((await t.app.inject({ method: 'GET', url: '/orgs', headers: { cookie: boss.cookie } })).statusCode, 401);
  assert.equal((await t.as(boss).get('/admin/api/overview')).statusCode, 200);
  assert.equal((await t.as(twin).get('/auth/me')).json().user.superAdmin, undefined, 'the customer app has no admin flag any more');
});

test('overview, search and detail pages work, and every view and search is audited', needsPg, async () => {
  const { t, boss, ann, annOrg } = await setup();
  const ov = (await t.as(boss).get('/admin/api/overview')).json();
  assert.equal(ov.users.total, 2, 'admins are not users'); assert.equal(ov.orgs.total, 2); assert.equal(ov.queue.queued, 0);
  assert.deepEqual((await t.as(boss).get('/admin/api/users?q=ANN@')).json().users.map((u: any) => u.email), ['ann@x.io']);
  assert.equal((await t.as(boss).get('/admin/api/users?q=%25')).json().users.length, 0, '% is a literal, not a wildcard');
  for (const inj of ["' OR '1'='1", '_', '\\', 'a'.repeat(5000), '{"$ne":null}']) {
    const r = await t.as(boss).get('/admin/api/users?q=' + encodeURIComponent(inj)); assert.equal(r.statusCode, 200, inj.slice(0, 20));
    assert.equal(r.json().users.length, 0, inj.slice(0, 20));
    assert.equal((await t.as(boss).get('/admin/api/orgs?q=' + encodeURIComponent(inj))).statusCode, 200);
  }
  const u = (await t.as(boss).get(`/admin/api/users/${ann.id}`)).json();
  assert.equal(u.user.email, 'ann@x.io'); assert.deepEqual(u.orgs.map((o: any) => [o.name, o.role]), [['Ann Co', 'owner']]);
  const o = (await t.as(boss).get(`/admin/api/orgs/${annOrg}`)).json();
  assert.equal(o.org.name, 'Ann Co'); assert.equal(o.plan.plan, 'free'); assert.deepEqual(o.members.map((m: any) => m.email), ['ann@x.io']);
  for (const bad of ['not-a-uuid', '00000000-0000-0000-0000-000000000000', "' OR 1=1--"]) {
    assert.equal((await t.as(boss).get(`/admin/api/users/${encodeURIComponent(bad)}`)).statusCode, 404);
    assert.equal((await t.as(boss).get(`/admin/api/orgs/${encodeURIComponent(bad)}`)).statusCode, 404);
  }
  const log = await audit(t);
  assert.ok(log.some((a: any) => a.action === 'view_user' && a.target_id === ann.id && a.admin_email === ADMIN));
  assert.ok(log.some((a: any) => a.action === 'view_org' && a.target_id === annOrg));
  assert.ok(log.some((a: any) => a.action === 'list_users' && a.detail.q === 'ann@'));
  const entries = (await t.as(boss).get('/admin/api/audit')).json().entries;
  assert.equal(entries[0].id > entries[entries.length - 1].id, true, 'newest first');
});

test('suspending a user logs them out everywhere and blocks login; unsuspend restores', needsPg, async () => {
  const { t, boss, ann, bob } = await setup();
  assert.equal((await t.as(boss).post(`/admin/api/users/${ann.id}/suspend`, {})).statusCode, 400, 'a reason is required');
  assert.equal((await t.as(boss).post(`/admin/api/users/${ann.id}/suspend`, { reason: 'abc' })).statusCode, 400);
  const r = await t.as(boss).post(`/admin/api/users/${ann.id}/suspend`, { reason: 'Spam runs against third-party sites' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await t.db.query(`select count(*)::int n from sessions where user_id = $1`, [ann.id])).rows[0].n, 0, 'sessions deleted at once');
  assert.equal((await t.as(ann).get('/orgs')).statusCode, 401, 'old session no longer works');
  const login = await t.post('/auth/login', { email: 'ann@x.io', password: 'correct-Horse-battery-9' });
  assert.equal(login.statusCode, 403); assert.match(login.json().message, /suspended/);
  const wrong = await t.post('/auth/login', { email: 'ann@x.io', password: 'wrong-Horse-battery-9' });
  assert.equal(wrong.statusCode, 401, 'a wrong password doesn\'t reveal the suspension');
  assert.equal((await t.as(boss).post(`/admin/api/users/${ann.id}/unsuspend`, { reason: 'Appeal accepted' })).statusCode, 200);
  assert.equal((await t.post('/auth/login', { email: 'ann@x.io', password: 'correct-Horse-battery-9' })).statusCode, 200);
  // second layer: a user marked suspended some other way (e.g. by hand in the database) can't use a live session either
  await t.db.query(`update users set suspended_at = now() where id = $1`, [bob.id]);
  assert.equal((await t.as(bob).get('/orgs')).statusCode, 401, 'session refused while suspended');
  assert.equal((await t.as(boss).post(`/admin/api/users/${boss.id}/suspend`, { reason: 'An admin id is not a user id' })).statusCode, 404);
  const acts = (await audit(t)).map((a: any) => a.action);
  assert.deepEqual(acts.filter((a: string) => /suspend/.test(a)), ['suspend_user', 'unsuspend_user']);
  assert.equal((await audit(t)).find((a: any) => a.action === 'suspend_user').detail.reason, 'Spam runs against third-party sites');
});

test('suspending an org blocks its dashboard, API keys and every way of starting runs; queued runs are cancelled; others unaffected', needsPg, async () => {
  const { t, boss, ann, annOrg, bob, bobOrg } = await setup();
  const key = (await t.as(ann).post(`/orgs/${annOrg}/keys`, { name: 'ci' })).json().key;
  const run1 = (await t.as(ann).post(`/orgs/${annOrg}/runs`, { url: 'http://127.0.0.1:1/', maxPages: 1 })).json().id;
  assert.ok(run1);
  const r = await t.as(boss).post(`/admin/api/orgs/${annOrg}/suspend`, { reason: 'Used to scan sites it does not own' });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().cancelledRuns, 1);
  assert.equal((await t.db.query(`select status from runs where id = $1`, [run1])).rows[0].status, 'cancelled');
  const blocked = await t.as(ann).get(`/orgs/${annOrg}`); assert.equal(blocked.statusCode, 403); assert.equal(blocked.json().error, 'org_suspended');
  assert.equal((await t.as(ann).post(`/orgs/${annOrg}/runs`, { url: 'http://127.0.0.1:1/' })).statusCode, 403);
  const k = await t.app.inject({ method: 'POST', url: '/v1/runs', payload: { url: 'http://127.0.0.1:1/' }, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } });
  assert.equal(k.statusCode, 403); assert.equal(k.json().error, 'org_suspended');
  const kd = await t.app.inject({ method: 'GET', url: '/v1/devices', headers: { authorization: `Bearer ${key}` } });
  assert.equal(kd.statusCode, 403, 'the API key itself is refused, not only run creation'); assert.equal(kd.json().error, 'org_suspended');
  // schedules / webhooks / CI all go through Runs.create: refused there too
  await assert.rejects((t as any).runs.create(annOrg, { userId: ann.id }, { url: 'http://127.0.0.1:1/' }), /suspended/);
  // a queued run that slipped in (e.g. inserted before) is never claimed while suspended
  await t.db.query(`insert into runs (org_id, target_url, config) values ($1, 'http://127.0.0.1:1/', '{}')`, [annOrg]);
  const w = new Worker(t.db, t.secretBox, { outRoot: t.outRoot } as any);
  assert.equal(await w.claim(), undefined, 'suspended org\'s queued run is not claimed');
  // other orgs carry on
  assert.equal((await t.as(bob).get(`/orgs/${bobOrg}`)).statusCode, 200);
  assert.equal((await t.as(bob).post(`/orgs/${bobOrg}/runs`, { url: 'http://127.0.0.1:1/', maxPages: 1 })).statusCode, 202);
  // unsuspend: back to normal, and the held run can now be claimed
  assert.equal((await t.as(boss).post(`/admin/api/orgs/${annOrg}/unsuspend`, { reason: 'Owner verified their domains' })).statusCode, 200);
  assert.equal((await t.as(ann).get(`/orgs/${annOrg}`)).statusCode, 200);
  const claimed: any[] = []; let c; while ((c = await w.claim())) claimed.push(c.org_id);
  assert.ok(claimed.includes(annOrg));
});

test('changing a plan goes through the same path as the support tool, with a reason, and is audited', needsPg, async () => {
  const { t, boss, annOrg } = await setup();
  assert.equal((await t.as(boss).post(`/admin/api/orgs/${annOrg}/plan`, { plan: 'enterprise', reason: 'Beta tester upgrade' })).statusCode, 400);
  assert.equal((await t.as(boss).post(`/admin/api/orgs/${annOrg}/plan`, { plan: 'team' })).statusCode, 400, 'reason required');
  const r = await t.as(boss).post(`/admin/api/orgs/${annOrg}/plan`, { plan: 'team', reason: 'Beta tester upgrade' });
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json(), { changed: true, from: 'free', to: 'team' });
  assert.equal((await t.db.query(`select plan from orgs where id = $1`, [annOrg])).rows[0].plan, 'team');
  const pc = (await t.db.query(`select by_operator, reason from plan_changes where org_id = $1`, [annOrg])).rows;
  assert.deepEqual(pc, [{ by_operator: ADMIN, reason: 'Beta tester upgrade' }]);
  assert.ok((await audit(t)).some((a: any) => a.action === 'set_plan' && a.detail.to === 'team'));
  assert.equal((await t.as(boss).post(`/admin/api/orgs/00000000-0000-0000-0000-000000000000/plan`, { plan: 'team', reason: 'Nobody home here' })).statusCode, 404);
});
