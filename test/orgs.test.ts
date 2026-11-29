/** Phase 2A step 3: organisations, invites, roles. Real Postgres + real HTTP layer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, type As } from './helpers/platform.js';

async function orgOf(t: Awaited<ReturnType<typeof platform>>, u: As, name = 'Acme') {
  const r = await t.as(u).post('/orgs', { name }); assert.equal(r.statusCode, 201, r.body); return r.json().id as string;
}
/** owner invites email as role; that user signs up (if needed) and accepts. */
async function join(t: Awaited<ReturnType<typeof platform>>, owner: As, orgId: string, email: string, role = 'member', existing?: As) {
  assert.equal((await t.as(owner).post(`/orgs/${orgId}/invites`, { email, role })).statusCode, 201);
  await t.flush();
  const token = t.mail.link(email, '/accept-invite');
  const u = existing ?? await t.user(email);
  const r = await t.as(u).post('/invites/accept', { token }); assert.equal(r.statusCode, 200, r.body);
  return u;
}

// ---------- works ----------
test('create, list, rename an org; invite -> accept -> member; owner sees invites, members see members', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io');
  const id = await orgOf(t, ann, '  Acme   QA ');
  assert.deepEqual((await t.as(ann).get('/orgs')).json().map((o: any) => [o.name, o.role]), [['Acme QA', 'owner']]);
  assert.equal((await t.as(ann).patch(`/orgs/${id}`, { name: 'Acme' })).json().name, 'Acme');
  assert.equal((await t.as(ann).post(`/orgs/${id}/invites`, { email: 'Bob@X.io', role: 'member' })).statusCode, 201);
  assert.equal((await t.as(ann).get(`/orgs/${id}/invites`)).json()[0].email, 'bob@x.io');
  await t.flush();
  const mail = t.mail.last('bob@x.io')!; assert.match(mail.text, /ann@x\.io invited you/); assert.doesNotMatch(mail.text, /Acme|token_hash/, 'no customer-chosen text in our emails');
  const inviteToken = t.mail.link('bob@x.io', '/accept-invite');   // before sign-up: that sends a newer (verification) email
  const bob = await t.user('bob@x.io');
  const acc = await t.as(bob).post('/invites/accept', { token: inviteToken });
  assert.deepEqual(acc.json(), { orgId: id, role: 'member', alreadyMember: false });
  assert.deepEqual((await t.as(bob).get(`/orgs/${id}/members`)).json().map((m: any) => [m.email, m.role]), [['ann@x.io', 'owner'], ['bob@x.io', 'member']]);
  assert.equal((await t.as(ann).get(`/orgs/${id}/invites`)).json().length, 0, 'accepted invite no longer pending');
});

test('roles: promote, hand over ownership, leave; delete the org with its name as confirmation', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await orgOf(t, ann);
  const bob = await join(t, ann, id, 'bob@x.io');
  assert.equal((await t.as(ann).patch(`/orgs/${id}/members/${bob.id}`, { role: 'owner' })).statusCode, 204);
  assert.equal((await t.as(ann).del(`/orgs/${id}/members/${ann.id}`)).statusCode, 204, 'ann leaves; bob is owner');
  assert.equal((await t.as(ann).get(`/orgs/${id}`)).statusCode, 404, 'ann lost access');
  assert.equal((await t.as(bob).del(`/orgs/${id}`, { confirmName: 'acme' })).statusCode, 400, 'confirmation must match exactly');
  assert.equal((await t.as(bob).del(`/orgs/${id}`, { confirmName: 'Acme' })).statusCode, 204);
  assert.equal((await t.as(bob).get(`/orgs/${id}`)).statusCode, 404);
  const n = async (tbl: string) => (await t.db.query(`select count(*)::int n from ${tbl}`)).rows[0].n;
  assert.equal(await n('memberships'), 0); assert.equal(await n('invites'), 0); assert.equal(await n('users'), 2, 'people keep their accounts');
});

// ---------- fails honestly ----------
test('bad input: names, emails, roles, expired / reused / unknown invites, not logged in', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await orgOf(t, ann);
  for (const name of ['', '   ', 'x'.repeat(101), 'Acme‮evil', 'Ac​me', 'a\u0000b', 42, null])
    assert.equal((await t.as(ann).post('/orgs', { name })).statusCode, 400, JSON.stringify(name));
  assert.equal((await t.as(ann).post(`/orgs/${id}/invites`, { email: 'nope' })).statusCode, 400);
  assert.equal((await t.as(ann).post(`/orgs/${id}/invites`, { email: 'c@x.io', role: 'admin' })).statusCode, 400);
  assert.equal((await t.as(ann).post(`/orgs/${id}/invites`, { email: 'ann@x.io' })).statusCode, 409, 'already a member');
  await t.as(ann).post(`/orgs/${id}/invites`, { email: 'cy@x.io' }); await t.flush();
  const token = t.mail.link('cy@x.io', '/accept-invite');
  assert.equal((await t.post('/invites/accept', { token })).statusCode, 401, 'must be logged in');
  const cy = await t.user('cy@x.io');
  t.clock.t += 8 * 86_400_000;
  const cyLater = await t.relogin(cy);                               // 8 days idle also ended cy's session (correct)
  assert.equal((await t.as(cyLater).post('/invites/accept', { token })).statusCode, 400, 'expired after 7 days');
  t.clock.t -= 8 * 86_400_000;
  assert.equal((await t.as(cy).post('/invites/accept', { token })).statusCode, 200);
  assert.equal((await t.as(cy).post('/invites/accept', { token })).statusCode, 400, 'single use');
  for (const tok of ['', 'x', 'A'.repeat(43), '../../x', 5]) assert.equal((await t.as(cy).post('/invites/accept', { token: tok })).statusCode, 400);
  assert.equal((await t.get('/orgs')).statusCode, 401);
});

// ---------- can't be abused ----------
test('ISOLATION: a user of org A gets 404 for every org-B route and changes nothing in org B', needsPg, async () => {
  const t = await platform();
  const a = await t.user('a@x.io'), b = await t.user('b@x.io');
  const A = await orgOf(t, a, 'A'), B = await orgOf(t, b, 'B');
  const bMember = await join(t, b, B, 'bm@x.io');
  await t.as(b).post(`/orgs/${B}/invites`, { email: 'pending@x.io' });
  const bInvite = (await t.as(b).get(`/orgs/${B}/invites`)).json()[0].id;
  const snapshot = async () => JSON.stringify([(await t.as(b).get(`/orgs/${B}`)).json().name, (await t.as(b).get(`/orgs/${B}/members`)).json(), (await t.as(b).get(`/orgs/${B}/invites`)).json()]);
  const before = await snapshot();
  const x = t.as(a);
  const attempts = [
    x.get(`/orgs/${B}`), x.patch(`/orgs/${B}`, { name: 'pwned' }), x.del(`/orgs/${B}`, { confirmName: 'B' }),
    x.get(`/orgs/${B}/members`), x.patch(`/orgs/${B}/members/${bMember.id}`, { role: 'owner' }), x.patch(`/orgs/${B}/members/${a.id}`, { role: 'owner' }),
    x.del(`/orgs/${B}/members/${bMember.id}`), x.del(`/orgs/${B}/members/${b.id}`), x.del(`/orgs/${B}/members/${a.id}`),
    x.post(`/orgs/${B}/invites`, { email: 'a2@x.io', role: 'owner' }), x.get(`/orgs/${B}/invites`), x.del(`/orgs/${B}/invites/${bInvite}`),
    // own org id, other org's objects
    x.patch(`/orgs/${A}/members/${bMember.id}`, { role: 'owner' }), x.del(`/orgs/${A}/members/${bMember.id}`), x.del(`/orgs/${A}/invites/${bInvite}`),
    // malformed ids must be 404, not 500
    x.get(`/orgs/not-a-uuid`), x.get(`/orgs/${B.toUpperCase()}`), x.get(`/orgs/${B}'--`), x.patch(`/orgs/${A}/members/zzz`, { role: 'owner' }), x.del(`/orgs/${A}/invites/1 OR 1=1`),
  ];
  for (const r of await Promise.all(attempts)) assert.equal(r.statusCode, 404, `${r.request?.method ?? ''} ${r.body}`);
  assert.equal(await snapshot(), before, 'org B unchanged');
  assert.deepEqual((await x.get('/orgs')).json().map((o: any) => o.name), ['A'], 'org B never appears in A\'s list');
});

test('members can\'t do owner things (403), can leave, and lose access immediately when removed', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await orgOf(t, ann);
  const bob = await join(t, ann, id, 'bob@x.io'), cy = await join(t, ann, id, 'cy@x.io');
  const xb = t.as(bob);
  for (const r of await Promise.all([xb.patch(`/orgs/${id}`, { name: 'x' }), xb.del(`/orgs/${id}`, { confirmName: 'Acme' }), xb.post(`/orgs/${id}/invites`, { email: 'z@x.io' }),
    xb.get(`/orgs/${id}/invites`), xb.patch(`/orgs/${id}/members/${bob.id}`, { role: 'owner' }), xb.del(`/orgs/${id}/members/${cy.id}`), xb.del(`/orgs/${id}/members/${ann.id}`)]))
    assert.equal(r.statusCode, 403, r.body);
  assert.equal((await t.as(cy).del(`/orgs/${id}/members/${cy.id}`)).statusCode, 204, 'leave');
  assert.equal((await t.as(ann).del(`/orgs/${id}/members/${bob.id}`)).statusCode, 204);
  assert.equal((await xb.get(`/orgs/${id}/members`)).statusCode, 404, 'removed member is out on the very next request');
});

test('an invite only works for the invited email: a forwarded link is useless, and stays valid for the right person', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await orgOf(t, ann);
  await t.as(ann).post(`/orgs/${id}/invites`, { email: 'dan@x.io', role: 'owner' }); await t.flush();
  const token = t.mail.link('dan@x.io', '/accept-invite');
  const mallory = await t.user('mallory@x.io');
  assert.equal((await t.as(mallory).post('/invites/accept', { token })).statusCode, 403);
  assert.equal((await t.as(mallory).get(`/orgs/${id}`)).statusCode, 404);
  const dan = await t.user('dan@x.io');
  assert.equal((await t.as(dan).post('/invites/accept', { token })).json().role, 'owner');
});

test('a newer invite replaces an older one; revoked invites stop working', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await orgOf(t, ann);
  await t.as(ann).post(`/orgs/${id}/invites`, { email: 'eve@x.io', role: 'owner' }); await t.flush(); const old = t.mail.link('eve@x.io', '/accept-invite');
  await t.as(ann).post(`/orgs/${id}/invites`, { email: 'eve@x.io', role: 'member' }); await t.flush(); const neu = t.mail.link('eve@x.io', '/accept-invite');
  const eve = await t.user('eve@x.io');
  assert.equal((await t.as(eve).post('/invites/accept', { token: old })).statusCode, 400, 'old owner invite no longer valid');
  const inv = (await t.as(ann).get(`/orgs/${id}/invites`)).json()[0].id;
  assert.equal((await t.as(ann).del(`/orgs/${id}/invites/${inv}`)).statusCode, 204);
  assert.equal((await t.as(eve).post('/invites/accept', { token: neu })).statusCode, 400, 'revoked');
});

test('an org never loses its last owner, even when two owners demote each other at the same moment', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await orgOf(t, ann);
  assert.equal((await t.as(ann).patch(`/orgs/${id}/members/${ann.id}`, { role: 'member' })).statusCode, 409);
  assert.equal((await t.as(ann).del(`/orgs/${id}/members/${ann.id}`)).statusCode, 409);
  const bob = await join(t, ann, id, 'bob@x.io', 'owner');
  for (let i = 0; i < 6; i++) {
    const ops = i % 2 ? [t.as(ann).patch(`/orgs/${id}/members/${bob.id}`, { role: 'member' }), t.as(bob).patch(`/orgs/${id}/members/${ann.id}`, { role: 'member' })]
                      : [t.as(ann).del(`/orgs/${id}/members/${ann.id}`), t.as(bob).del(`/orgs/${id}/members/${bob.id}`)];
    const res = await Promise.all(ops); const codes = res.map(r => r.statusCode).sort();
    assert.deepEqual(codes, [204, 409], `round ${i}: ${JSON.stringify(res.map(r => [r.statusCode, r.body]))}`);
    const owners = (await t.db.query(`select count(*)::int n from memberships where org_id = $1 and role = 'owner'`, [id])).rows[0].n;
    assert.equal(owners, 1);
    // restore two owners for the next round
    const m = (await t.db.query(`select u.email, m.user_id from users u left join memberships m on m.user_id = u.id and m.org_id = $1 where u.email in ('ann@x.io','bob@x.io')`, [id])).rows;
    for (const r of m) if (!r.user_id) await t.db.query(`insert into memberships (org_id, user_id, role) select $1, id, 'owner' from users where email = $2`, [id, r.email]);
    await t.db.query(`update memberships set role = 'owner' where org_id = $1`, [id]);
  }
});

test('limits: at most 10 owned orgs per user, also under concurrent requests; CSRF token required', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io');
  const codes = (await Promise.all(Array.from({ length: 14 }, (_, i) => t.as(ann).post('/orgs', { name: 'O' + i })))).map(r => r.statusCode);
  assert.equal(codes.filter(c => c === 201).length, 10); assert.equal(codes.filter(c => c === 429).length, 4);
  const noCsrf = await t.app.inject({ method: 'POST', url: '/orgs', payload: { name: 'x' }, headers: { cookie: ann.cookie, 'content-type': 'application/json' } });
  assert.equal(noCsrf.statusCode, 403);
});
