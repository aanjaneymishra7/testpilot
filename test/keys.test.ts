/** Phase 2A step 4: org API keys. Real Postgres + real HTTP layer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js';
import { platform, type As } from './helpers/platform.js';
import { sha256 } from '../src/accounts/crypto.js';

type P = Awaited<ReturnType<typeof platform>>;
async function org(t: P, u: As, name = 'Acme') { return (await t.as(u).post('/orgs', { name })).json().id as string; }
async function key(t: P, u: As, orgId: string, name = 'CI') { const r = await t.as(u).post(`/orgs/${orgId}/keys`, { name }); assert.equal(r.statusCode, 201, r.body); return r.json(); }
const whoami = (t: P, k: string, how: 'bearer' | 'x' = 'bearer', extra: Record<string, string> = {}) =>
  t.app.inject({ method: 'GET', url: '/v1/whoami', headers: { ...(how === 'bearer' ? { authorization: `Bearer ${k}` } : { 'x-api-key': k }), ...extra } });

// ---------- works ----------
test('owner creates a key (shown once), it authenticates /v1, list shows only prefix + last use, revoke stops it', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await org(t, ann);
  const k = await key(t, ann, id, 'GitHub Actions');
  assert.match(k.key, /^tp_live_[A-Za-z0-9]{49}$/); assert.ok(k.key.startsWith(k.prefix)); assert.match(k.notice, /not be shown again/);
  const w = await whoami(t, k.key); assert.equal(w.statusCode, 200, w.body);
  assert.deepEqual(w.json(), { org: { id, name: 'Acme' }, key: { id: k.id, name: 'GitHub Actions', prefix: k.prefix } });
  assert.equal((await whoami(t, k.key, 'x')).statusCode, 200, 'x-api-key header also accepted');
  const list = (await t.as(ann).get(`/orgs/${id}/keys`)).json();
  assert.equal(list.length, 1); assert.equal(list[0].prefix, k.prefix); assert.equal(list[0].created_by, 'ann@x.io'); assert.ok(list[0].last_used_at);
  assert.ok(!JSON.stringify(list).includes(k.key.slice(14)), 'secret part never listed');
  assert.equal((await t.as(ann).del(`/orgs/${id}/keys/${k.id}`)).statusCode, 204);
  assert.equal((await t.as(ann).del(`/orgs/${id}/keys/${k.id}`)).statusCode, 204, 'revoking twice is fine');
  assert.equal((await whoami(t, k.key)).statusCode, 401, 'revoked key rejected immediately');
});

// ---------- fails honestly ----------
test('bad names, missing / malformed keys get clear 4xx; members can see keys but not create or revoke them', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await org(t, ann);
  for (const name of ['', '   ', 'x'.repeat(101), 'a‮b', 5, null]) assert.equal((await t.as(ann).post(`/orgs/${id}/keys`, { name })).statusCode, 400, JSON.stringify(name));
  const none = await t.app.inject({ method: 'GET', url: '/v1/whoami' });
  assert.equal(none.statusCode, 401); assert.equal(none.headers['www-authenticate'], 'Bearer');
  for (const bad of ['tp_live_short', 'tp_test_' + 'A'.repeat(49), 'x'.repeat(5000), 'tp_live_' + 'A'.repeat(49) + '\n', "' OR 1=1 --"]) assert.equal((await whoami(t, bad)).statusCode, 401);
  await t.as(ann).post(`/orgs/${id}/invites`, { email: 'bob@x.io' }); await t.flush();
  const inv = t.mail.link('bob@x.io', '/accept-invite'); const bob = await t.user('bob@x.io'); await t.as(bob).post('/invites/accept', { token: inv });
  const k = await key(t, ann, id);
  assert.equal((await t.as(bob).get(`/orgs/${id}/keys`)).statusCode, 200);
  assert.equal((await t.as(bob).post(`/orgs/${id}/keys`, { name: 'mine' })).statusCode, 403);
  assert.equal((await t.as(bob).del(`/orgs/${id}/keys/${k.id}`)).statusCode, 403);
  assert.equal((await whoami(t, k.key)).statusCode, 200);
});

// ---------- can't be abused ----------
test('ISOLATION: org A can\'t list, revoke or use org B\'s keys; a key only ever speaks for its own org', needsPg, async () => {
  const t = await platform(); const a = await t.user('a@x.io'), b = await t.user('b@x.io');
  const A = await org(t, a, 'A'), B = await org(t, b, 'B');
  const kb = await key(t, b, B), ka = await key(t, a, A);
  for (const r of await Promise.all([t.as(a).get(`/orgs/${B}/keys`), t.as(a).post(`/orgs/${B}/keys`, { name: 'x' }), t.as(a).del(`/orgs/${B}/keys/${kb.id}`),
    t.as(a).del(`/orgs/${A}/keys/${kb.id}`), t.as(a).del(`/orgs/${A}/keys/not-a-uuid`)])) assert.equal(r.statusCode, 404, r.body);
  assert.equal((await whoami(t, kb.key)).json().org.id, B, 'B\'s key still works');
  assert.equal((await whoami(t, ka.key)).json().org.id, A);
  assert.equal((await t.as(b).get(`/orgs/${B}/keys`)).json().length, 1, 'nothing was added to B');
});

test('keys and sessions don\'t mix: cookies are ignored on /v1, and a key can\'t open dashboard routes', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await org(t, ann); const k = await key(t, ann, id);
  assert.equal((await t.app.inject({ method: 'GET', url: '/v1/whoami', headers: { cookie: ann.cookie } })).statusCode, 401, 'a logged-in browser alone can\'t call the key API');
  for (const url of ['/orgs', `/orgs/${id}`, `/orgs/${id}/keys`, '/auth/me'])
    assert.equal((await t.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${k.key}` } })).statusCode, 401, url);
  assert.equal((await t.app.inject({ method: 'POST', url: `/orgs/${id}/keys`, payload: { name: 'x' }, headers: { authorization: `Bearer ${k.key}`, 'content-type': 'application/json' } })).statusCode, 401, 'a key can\'t mint more keys');
});

test('failed keys: 30 per IP per 15 min then 429, but a valid key from that IP keeps working', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await org(t, ann); const k = await key(t, ann, id);
  for (let i = 0; i < 30; i++) assert.equal((await whoami(t, 'tp_live_' + 'A'.repeat(48) + (i % 10))).statusCode, 401);
  assert.equal((await whoami(t, 'tp_live_' + 'B'.repeat(49))).statusCode, 429);
  assert.equal((await whoami(t, k.key)).statusCode, 200, 'real customer on the same IP not locked out');
  t.clock.t += 16 * 60_000;
  assert.equal((await whoami(t, 'tp_live_' + 'C'.repeat(49))).statusCode, 401, 'window expires');
});

test('the database never holds a usable key; deleting the org kills its keys; keys outlive their creator\'s membership (owners revoke)', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await org(t, ann);
  await t.as(ann).post(`/orgs/${id}/invites`, { email: 'bob@x.io', role: 'owner' }); await t.flush();
  const inv = t.mail.link('bob@x.io', '/accept-invite'); const bob = await t.user('bob@x.io'); await t.as(bob).post('/invites/accept', { token: inv });
  const k = await key(t, bob, id);
  const dump = JSON.stringify((await t.db.query('select * from api_keys')).rows);
  assert.ok(!dump.includes(k.key)); assert.ok(!dump.includes(k.key.slice(14)));
  assert.equal((await t.db.query('select count(*)::int n from api_keys where key_hash = $1', [sha256(k.key)])).rows[0].n, 1);
  await t.as(bob).del(`/orgs/${id}/members/${bob.id}`);
  assert.equal((await whoami(t, k.key)).statusCode, 200, 'org-owned key keeps working after its creator leaves');
  assert.equal((await t.as(ann).get(`/orgs/${id}/keys`)).json()[0].created_by, 'bob@x.io', 'owners can see who made it, and revoke it');
  await t.as(ann).del(`/orgs/${id}`, { confirmName: 'Acme' });
  assert.equal((await whoami(t, k.key)).statusCode, 401, 'org deleted -> key dead');
});

test('at most 25 active keys per org, also under concurrent requests; revoked keys free a slot', needsPg, async () => {
  const t = await platform(); const ann = await t.user('ann@x.io'); const id = await org(t, ann);
  const codes = (await Promise.all(Array.from({ length: 30 }, (_, i) => t.as(ann).post(`/orgs/${id}/keys`, { name: 'k' + i })))).map(r => r.statusCode);
  assert.equal(codes.filter(c => c === 201).length, 25); assert.equal(codes.filter(c => c === 429).length, 5);
  const one = (await t.as(ann).get(`/orgs/${id}/keys`)).json()[0];
  await t.as(ann).del(`/orgs/${id}/keys/${one.id}`);
  assert.equal((await t.as(ann).post(`/orgs/${id}/keys`, { name: 'again' })).statusCode, 201);
});
