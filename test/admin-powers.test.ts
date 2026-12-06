/** SCOPE-14: what the separate admin can do: every user (filters, pages, CSV), account controls, deleting users and
 *  organisations, every run across tenants. Every action needs a reason (changes) and is audited. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, PW } from './helpers/platform.js';

const audit = async (t: any, action?: string) => (await t.db.query(`select admin_email, action, target_kind, target_id::text, detail from admin_audit ${action ? 'where action = $1' : ''} order by id`, action ? [action] : [])).rows;
const setup = async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const boss = await t.admin('boss@testpilot.test');
  const ann = await t.user('ann@x.io'); const annOrg = (await t.as(ann).post('/orgs', { name: 'Ann Co' })).json().id;
  const bob = await t.user('bob@x.io'); const bobOrg = (await t.as(bob).post('/orgs', { name: 'Bob Ltd' })).json().id;
  return { t, boss, ann, annOrg, bob, bobOrg };
};
const join = async (t: any, owner: any, orgId: string, member: any, role = 'member') => {
  await t.as(owner).post(`/orgs/${orgId}/invites`, { email: member.email, role }); await t.flush();
  const r = await t.as(member).post('/invites/accept', { token: t.mail.link(member.email, '/accept-invite') }); assert.ok(r.statusCode < 300, r.body);
};

test('every user: filters, sort, search and 50 per page, with orgs and plans; audited', needsPg, async () => {
  const { t, boss, ann, annOrg } = await setup();
  for (let i = 0; i < 53; i++) await t.db.query(`insert into users (email, password_hash, created_at, email_verified_at) values ($1, 'x', now() - make_interval(mins => $2), $3)`,
    [`u${String(i).padStart(2, '0')}@bulk.io`, i, i % 2 ? new Date() : null]);
  await t.as(boss).post(`/admin/api/orgs/${annOrg}/plan`, { plan: 'team', reason: 'For the plans column' });
  const p1 = (await t.as(boss).get('/admin/api/users')).json();
  assert.equal(p1.total, 55); assert.equal(p1.users.length, 50); assert.equal(p1.pageSize, 50);
  const p2 = (await t.as(boss).get('/admin/api/users?page=2')).json();
  assert.equal(p2.users.length, 5); assert.equal(new Set([...p1.users, ...p2.users].map((u: any) => u.id)).size, 55, 'pages don\'t overlap');
  const a = [...p1.users, ...p2.users].find((u: any) => u.email === 'ann@x.io');
  assert.equal(a.orgs, 1); assert.deepEqual(a.plans, ['team']); assert.equal(a.verified, true);
  assert.equal((await t.as(boss).get('/admin/api/users?status=unconfirmed')).json().total, 27);
  assert.equal((await t.as(boss).get('/admin/api/users?status=confirmed')).json().total, 28);
  await t.as(boss).post(`/admin/api/users/${ann.id}/suspend`, { reason: 'For the filter test' });
  assert.deepEqual((await t.as(boss).get('/admin/api/users?status=suspended')).json().users.map((u: any) => u.email), ['ann@x.io']);
  const byEmail = (await t.as(boss).get('/admin/api/users?sort=email')).json().users.map((u: any) => u.email);
  assert.deepEqual(byEmail.slice(0, 3), ['ann@x.io', 'bob@x.io', 'u00@bulk.io']);
  assert.deepEqual((await t.as(boss).get('/admin/api/users?q=BULK.IO&status=all&page=2')).json().users.length, 3);
  for (const junk of ['page=-5', 'page=abc', 'status=evil', 'sort=email;drop', 'page=99999999']) assert.equal((await t.as(boss).get('/admin/api/users?' + junk)).statusCode, 200, junk);
  assert.ok((await audit(t, 'list_users')).length >= 5);
});

test('CSV export: every user, their organisations, safe for spreadsheets; audited', needsPg, async () => {
  const { t, boss, ann, annOrg, bob } = await setup();
  await t.db.query(`insert into users (email, password_hash) values ('=cmd@evil.io', 'x')`);
  await t.as(ann).patch(`/orgs/${annOrg}`, { name: '=HYPERLINK("http://evil","x"), Co' });
  const r = await t.as(boss).get('/admin/api/users.csv');
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['content-type']), /^text\/csv/); assert.match(String(r.headers['content-disposition']), /^attachment; filename="testpilot-users-\d{4}-\d{2}-\d{2}\.csv"$/);
  const lines = r.body.trim().split('\r\n');
  assert.equal(lines[0], 'id,email,joined,email_confirmed,suspended,last_seen,organisations');
  assert.equal(lines.length, 4);
  assert.ok(lines.some((l: string) => l.startsWith(ann.id + ',ann@x.io,')));
  assert.ok(lines.some((l: string) => l.includes(`"'=HYPERLINK(""http://evil"",""x""), Co (owner, free)"`)), 'formula neutralised and quoted: ' + lines.join('\n'));
  assert.ok(lines.some((l: string) => l.includes(`"'=cmd@evil.io"`)));
  assert.ok(!lines.some((l: string) => /,=|^=/.test(l)), 'no cell starts with =');
  assert.equal((await t.as(bob).get('/admin/api/users.csv')).statusCode, 404);
  assert.deepEqual((await audit(t, 'export_users')).map((a: any) => a.detail.rows), [3]);
});

test('account controls: log out everywhere, send a reset link, confirm email; each needs a reason and is audited', needsPg, async () => {
  const { t, boss, ann } = await setup();
  const ann2 = await t.relogin(ann);
  for (const a of ['logout', 'password-reset', 'confirm-email']) assert.equal((await t.as(boss).post(`/admin/api/users/${ann.id}/${a}`, {})).statusCode, 400, a + ' needs a reason');
  const lo = await t.as(boss).post(`/admin/api/users/${ann.id}/logout`, { reason: 'Shared laptop was stolen' });
  assert.deepEqual(lo.json(), { sessionsEnded: 2 });
  assert.equal((await t.as(ann).get('/orgs')).statusCode, 401); assert.equal((await t.as(ann2).get('/orgs')).statusCode, 401);
  // reset link: the normal one-hour link reaches the user; the admin never sees it
  const rs = await t.as(boss).post(`/admin/api/users/${ann.id}/password-reset`, { reason: 'User asked by email' });
  assert.deepEqual(rs.json(), { sentTo: 'ann@x.io' }); assert.ok(!rs.body.includes('token'));
  await t.flush();
  const link = t.mail.link('ann@x.io', '/reset-password');
  assert.equal((await t.post('/auth/reset-password', { token: link, password: 'brand-New-password-1' })).statusCode, 200);
  assert.equal((await t.post('/auth/login', { email: 'ann@x.io', password: 'brand-New-password-1' })).statusCode, 200);
  // confirm email for someone stuck without the email
  assert.equal((await t.post('/auth/signup', { email: 'stuck@x.io', password: PW })).statusCode, 202);
  const stuck = (await t.db.query(`select id from users where email = 'stuck@x.io'`)).rows[0].id;
  assert.equal((await t.post('/auth/login', { email: 'stuck@x.io', password: PW })).statusCode, 403);
  const ce = await t.as(boss).post(`/admin/api/users/${stuck}/confirm-email`, { reason: 'Their mail server bounces us' });
  assert.deepEqual(ce.json(), { confirmed: true, changed: true });
  assert.equal((await t.post('/auth/login', { email: 'stuck@x.io', password: PW })).statusCode, 200);
  assert.equal((await t.as(boss).post(`/admin/api/users/${stuck}/confirm-email`, { reason: 'Clicking it twice' })).json().changed, false);
  for (const a of ['logout', 'password-reset', 'confirm-email']) assert.equal((await t.as(boss).post(`/admin/api/users/00000000-0000-0000-0000-000000000000/${a}`, { reason: 'Nobody home here' })).statusCode, 404);
  assert.deepEqual((await audit(t)).filter((a: any) => ['logout_user', 'send_password_reset', 'confirm_email'].includes(a.action)).map((a: any) => [a.action, a.detail.email, a.detail.reason]), [
    ['logout_user', 'ann@x.io', 'Shared laptop was stolen'], ['send_password_reset', 'ann@x.io', 'User asked by email'],
    ['confirm_email', 'stuck@x.io', 'Their mail server bounces us'], ['confirm_email', 'stuck@x.io', 'Clicking it twice']]);
});

test('changing a role keeps at least one owner; deleting a user follows the same rules as self-deletion', needsPg, async () => {
  const { t, boss, ann, annOrg, bob, bobOrg } = await setup();
  await join(t, ann, annOrg, bob);
  const role = (org: string, u: any, r: string) => t.as(boss).post(`/admin/api/orgs/${org}/members/${u.id}/role`, { role: r, reason: 'Owner asked support' });
  assert.equal((await role(annOrg, ann, 'member')).statusCode, 409, 'last owner');
  assert.equal((await role(annOrg, bob, 'admin')).statusCode, 400, 'only owner or member');
  assert.equal((await role(annOrg, bob, 'owner')).statusCode, 200);
  assert.equal((await role(annOrg, ann, 'member')).statusCode, 200, 'now someone else owns it');
  assert.equal((await role(bobOrg, ann, 'owner')).statusCode, 404, 'not a member there');
  // delete: bob is now the only owner of Ann Co (which has a second member): refused
  assert.equal((await t.as(boss).post(`/admin/api/users/${bob.id}/delete`, { confirm: 'bob@x.io' })).statusCode, 400, 'reason');
  assert.equal((await t.as(boss).post(`/admin/api/users/${bob.id}/delete`, { confirm: 'ann@x.io', reason: 'Asked to be forgotten' })).statusCode, 400, 'typed email must match');
  const blocked = await t.as(boss).post(`/admin/api/users/${bob.id}/delete`, { confirm: 'BOB@x.io', reason: 'Asked to be forgotten' });
  assert.equal(blocked.statusCode, 409); assert.match(blocked.json().message, /only owner of "Ann Co"/);
  assert.equal((await role(annOrg, ann, 'owner')).statusCode, 200);
  const del = await t.as(boss).post(`/admin/api/users/${bob.id}/delete`, { confirm: 'bob@x.io', reason: 'Asked to be forgotten' });
  assert.equal(del.statusCode, 200, del.body); assert.deepEqual(del.json(), { deleted: 'bob@x.io', deletedOrgs: ['Bob Ltd'] });
  assert.equal((await t.db.query(`select count(*)::int n from users where email = 'bob@x.io'`)).rows[0].n, 0);
  assert.equal((await t.db.query(`select count(*)::int n from orgs where id = $1`, [bobOrg])).rows[0].n, 0, 'his solo org went with him');
  assert.equal((await t.db.query(`select count(*)::int n from orgs where id = $1`, [annOrg])).rows[0].n, 1, 'shared org stays');
  assert.equal((await t.as(bob).get('/orgs')).statusCode, 401);
  assert.deepEqual((await audit(t, 'delete_user')).map((a: any) => [a.detail.email, a.detail.deletedOrgs]), [['bob@x.io', ['Bob Ltd']]]);
  assert.deepEqual((await audit(t, 'change_role')).map((a: any) => [a.detail.email, a.detail.role]), [['bob@x.io', 'owner'], ['ann@x.io', 'member'], ['ann@x.io', 'owner']]);
});

test('deleting an organisation needs its exact name and a reason; it takes its runs with it; audited', needsPg, async () => {
  const { t, boss, ann, annOrg, bobOrg } = await setup();
  await t.as(ann).post(`/orgs/${annOrg}/runs`, { url: 'http://127.0.0.1:1/', maxPages: 1 });
  assert.equal((await t.as(boss).post(`/admin/api/orgs/${annOrg}/delete`, { confirm: 'Ann Co' })).statusCode, 400);
  assert.equal((await t.as(boss).post(`/admin/api/orgs/${annOrg}/delete`, { confirm: 'ann co', reason: 'Owner asked by email' })).statusCode, 400);
  const r = await t.as(boss).post(`/admin/api/orgs/${annOrg}/delete`, { confirm: 'Ann Co', reason: 'Owner asked by email' });
  assert.equal(r.statusCode, 200); assert.deepEqual(r.json(), { deleted: 'Ann Co' });
  assert.equal((await t.db.query(`select count(*)::int n from runs where org_id = $1`, [annOrg])).rows[0].n, 0);
  assert.equal((await t.as(ann).get(`/orgs/${annOrg}`)).statusCode, 404);
  assert.equal((await t.as(ann).get('/auth/me')).statusCode, 200, 'the member keeps their account');
  assert.equal((await t.db.query(`select count(*)::int n from orgs where id = $1`, [bobOrg])).rows[0].n, 1);
  assert.deepEqual((await audit(t, 'delete_org')).map((a: any) => [a.target_id, a.detail.name, a.detail.runs]), [[annOrg, 'Ann Co', 1]]);
  assert.equal((await t.as(boss).post(`/admin/api/orgs/${annOrg}/delete`, { confirm: 'Ann Co', reason: 'Owner asked again' })).statusCode, 404);
});

test('all runs across every organisation: filters, cursor paging, run detail with issues; org page lists projects', needsPg, async () => {
  const { t, boss, ann, annOrg, bob, bobOrg } = await setup();
  const ins = (org: string, url: string, status: string, user: string | null, i: number, kind = 'web') => t.db.query(`insert into runs (org_id, created_by_user, target_url, config, status, kind, created_at, finished_at)
    values ($1, $2, $3, '{}', $4, $5, now() - make_interval(secs => $6), case when $4 in ('passed','failed','error','cancelled') then now() end) returning id`, [org, user, url, status, kind, i]).then(r => r.rows[0].id);
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) ids.push(await ins(i % 2 ? annOrg : bobOrg, `https://site${i}.example/`, i % 3 ? 'passed' : 'failed', i % 2 ? ann.id : bob.id, i, i === 7 ? 'api' : 'web'));
  await t.db.query(`insert into findings (run_id, org_id, severity, type, url, message) values ($1, $2, 'major', 'console', 'https://site1.example/', 'Uncaught <script>alert(1)</script>')`, [ids[1], annOrg]);
  const p1 = (await t.as(boss).get('/admin/api/runs')).json();
  assert.equal(p1.runs.length, 50); assert.equal(p1.runs[0].id, ids[0], 'newest first');
  assert.deepEqual(new Set(p1.runs.map((r: any) => r.org_name)), new Set(['Ann Co', 'Bob Ltd']), 'across tenants');
  const p2 = (await t.as(boss).get('/admin/api/runs?before=' + p1.next)).json();
  assert.equal(p2.runs.length, 10); assert.equal(p2.next, null); assert.equal(p2.runs[9].id, ids[59]);
  assert.equal((await t.as(boss).get('/admin/api/runs?status=failed')).json().runs.length, 20);
  assert.deepEqual((await t.as(boss).get('/admin/api/runs?kind=api')).json().runs.map((r: any) => r.id), [ids[7]]);
  assert.ok((await t.as(boss).get('/admin/api/runs?q=bob')).json().runs.every((r: any) => r.org_name === 'Bob Ltd'));
  assert.deepEqual((await t.as(boss).get('/admin/api/runs?q=site13.example')).json().runs.map((r: any) => r.id), [ids[13]]);
  assert.ok((await t.as(boss).get('/admin/api/runs?org=' + annOrg)).json().runs.every((r: any) => r.org_id === annOrg));
  const one = (await t.as(boss).get('/admin/api/runs/' + ids[1])).json();
  assert.equal(one.run.org_name, 'Ann Co'); assert.equal(one.run.started_by, 'ann@x.io'); assert.equal(one.findings[0].message, 'Uncaught <script>alert(1)</script>');
  assert.ok(!('secrets_enc' in one.run) && !('config' in one.run), 'no secrets or raw config');
  assert.equal(p1.runs.find((r: any) => r.id === ids[1]).issues, 1);
  assert.equal((await t.as(boss).get('/admin/api/runs/00000000-0000-0000-0000-000000000000')).statusCode, 404);
  assert.equal((await t.as(bob).get('/admin/api/runs')).statusCode, 404);
  assert.equal((await t.as(bob).get('/admin/api/runs/' + ids[1])).statusCode, 404);
  assert.ok((await audit(t, 'view_run')).some((a: any) => a.target_id === ids[1] && a.target_kind === 'run'));
  // org page: projects listed
  const pr = await t.as(ann).post(`/orgs/${annOrg}/projects`, { name: 'Marketing site', config: { url: 'https://example.com/' } });
  assert.ok(pr.statusCode < 300, pr.body);
  const o = (await t.as(boss).get(`/admin/api/orgs/${annOrg}`)).json();
  assert.deepEqual(o.projects.map((p: any) => [p.name, p.url]), [['Marketing site', 'https://example.com/']]);
});
