/** Phase 2A step 5: domain verification. Real Postgres + HTTP layer; fake DNS; local stand-ins for public sites via the SSRF guard. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { needsPg } from './helpers/pg.js';
import { platform, type As } from './helpers/platform.js';
import { normalizeHost } from '../src/domains/service.js';

// Fake world: DNS TXT records, and which IP each hostname resolves to. 127.0.0.2 plays "a public site".
const txt = new Map<string, string[]>();
const ipOf = new Map<string, string>();
const PUBLIC_IP = '127.0.0.2';
let fileSrv: http.Server; const files = new Map<string, { status?: number; body?: string; location?: string }>(); const hits: string[] = [];
let internalHits = 0;
async function world() {
  if (fileSrv) return;
  fileSrv = http.createServer((q, s) => {
    const host = String(q.headers.host).split(':')[0]; hits.push(host + q.url);
    const f = files.get(host);
    if (!f) { s.writeHead(404); return s.end('nope'); }
    if (f.location) { s.writeHead(302, { location: f.location }); return s.end(); }
    s.writeHead(f.status ?? 200); s.end(f.body ?? '');
  });
  await new Promise<void>(r => fileSrv.listen(5951, PUBLIC_IP, r));
  const internal = http.createServer((_q, s) => { internalHits++; s.end('INTERNAL SECRET'); });
  await new Promise<void>(r => internal.listen(5951, '127.0.0.1', r));
  fileSrv.unref(); internal.unref();
}
const deps = {
  domainDeps: {
    resolveTxt: async (name: string) => { const v = txt.get(name); if (!v) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return v.map(x => [x]); },
    guard: { lookupFn: async (h: string) => [ipOf.get(h) ?? PUBLIC_IP], treatAsPublic: [PUBLIC_IP] },
    fileUrl: (host: string) => `http://${host}:5951/.well-known/testpilot-verify.txt`,
  },
};
type P = Awaited<ReturnType<typeof platform>>;
async function setup() { await world(); const t = await platform(deps); const ann = await t.user('ann@x.io'); const org = (await t.as(ann).post('/orgs', { name: 'Acme' })).json().id; return { t, ann, org }; }
async function add(t: P, u: As, org: string, host: string, includeSubdomains = false) {
  const r = await t.as(u).post(`/orgs/${org}/domains`, { host, includeSubdomains }); assert.equal(r.statusCode, 201, r.body); return r.json();
}
const verify = (t: P, u: As, org: string, id: string) => t.as(u).post(`/orgs/${org}/domains/${id}/verify`);

// ---------- unit ----------
test('host rules: public suffixes (com, co.uk, github.io, vercel.app), IPs, single labels and non-ASCII are refused', () => {
  assert.equal(normalizeHost(' Staging.Example.COM. '), 'staging.example.com');
  assert.equal(normalizeHost('https://staging.example.com/path?x'), 'staging.example.com');
  assert.equal(normalizeHost('me.github.io'), 'me.github.io', 'your own site under a shared host is fine');
  for (const bad of ['com', 'co.uk', 'github.io', 'vercel.app', 'herokuapp.com', 'localhost', '10.0.0.1', '[::1]', '::1', 'exämple.com', 'a..b.com', '-a.com', 'a.com:443', '', 5, null, 'x'.repeat(250) + '.com'])
    assert.throws(() => normalizeHost(bad), undefined, String(bad));
});

// ---------- works ----------
test('verify with a DNS TXT record; the site is then approved for active tests (exact host only)', needsPg, async () => {
  const { t, ann, org } = await setup();
  const d = await add(t, ann, org, 'staging.dns-ok.io');
  assert.equal(d.instructions.dns.name, '_testpilot-verify.staging.dns-ok.io'); assert.match(d.instructions.dns.value, /^testpilot-verify=[A-Za-z0-9_-]{43}$/);
  assert.equal(await t.domains.approvedForActive(org, 'https://staging.dns-ok.io/'), false, 'not before verification');
  txt.set('_testpilot-verify.staging.dns-ok.io', ['v=spf1 -all', d.instructions.dns.value]);
  const v = await verify(t, ann, org, d.id); assert.deepEqual(v.json(), { verified: true, method: 'dns' });
  assert.equal(await t.domains.approvedForActive(org, 'https://staging.dns-ok.io:8443/x'), true);
  assert.equal(await t.domains.approvedForActive(org, 'https://a.staging.dns-ok.io/'), false, 'subdomains not included');
  assert.equal((await t.as(ann).get(`/orgs/${org}/domains`)).json()[0].verified, true);
});

test('verify with the file; include-subdomains (DNS only) covers subdomains but not look-alike hosts', needsPg, async () => {
  const { t, ann, org } = await setup();
  const d = await add(t, ann, org, 'file-ok.io');
  files.set('file-ok.io', { body: d.instructions.file.content + '\n' });
  assert.deepEqual((await verify(t, ann, org, d.id)).json(), { verified: true, method: 'file' });
  const w = await add(t, ann, org, 'wild.io', true);
  files.set('wild.io', { body: w.instructions.file.content });
  const v = (await verify(t, ann, org, w.id)).json();
  assert.equal(v.verified, false); assert.match(v.error, /only be verified with the DNS record/);
  txt.set('_testpilot-verify.wild.io', [w.instructions.dns.value]);
  assert.equal((await verify(t, ann, org, w.id)).json().verified, true);
  for (const [u, ok] of [['https://wild.io/', true], ['https://a.b.wild.io/', true], ['https://evilwild.io/', false], ['https://wild.io.evil.com/', false], ['not a url', false]] as const)
    assert.equal(await t.domains.approvedForActive(org, u), ok, u);
});

// ---------- fails honestly ----------
test('wrong value, missing file, wrong file, oversized file: clear reasons; duplicates and bad hosts refused', needsPg, async () => {
  const { t, ann, org } = await setup();
  for (const host of ['com', 'github.io', '1.2.3.4', 'bad host']) assert.equal((await t.as(ann).post(`/orgs/${org}/domains`, { host })).statusCode, 400, host);
  const d = await add(t, ann, org, 'fails.io');
  assert.equal((await t.as(ann).post(`/orgs/${org}/domains`, { host: 'FAILS.io' })).statusCode, 409);
  let v = (await verify(t, ann, org, d.id)).json(); assert.equal(v.verified, false); assert.match(v.error, /no TXT record/); assert.match(v.error, /answered 404/);
  txt.set('_testpilot-verify.fails.io', ['testpilot-verify=someone-elses-token-aaaaaaaaaaaaaaaaaaaaaaaa']);
  files.set('fails.io', { body: 'wrong' });
  v = (await verify(t, ann, org, d.id)).json(); assert.match(v.error, /doesn't match/); assert.match(v.error, /doesn't contain the token/);
  files.set('fails.io', { body: d.instructions.file.content + 'x'.repeat(5000) });
  v = (await verify(t, ann, org, d.id)).json(); assert.equal(v.verified, false); assert.match(v.error, /too large|doesn't contain/);
  assert.equal((await t.as(ann).get(`/orgs/${org}/domains`)).json()[0].lastError.length > 0, true, 'reason is stored for the dashboard');
});

// ---------- can't be abused ----------
test('SSRF: verification never reaches internal addresses, directly or through a redirect', needsPg, async () => {
  const { t, ann, org } = await setup();
  internalHits = 0;
  for (const [host, ip] of [['internal.evil.io', '127.0.0.1'], ['meta.evil.io', '169.254.169.254'], ['lan.evil.io', '10.0.0.5']]) {
    ipOf.set(host, ip);
    const d = await add(t, ann, org, host);
    const v = (await verify(t, ann, org, d.id)).json();
    assert.equal(v.verified, false); assert.match(v.error, /File: .* could not be fetched/, host);
  }
  const r = await add(t, ann, org, 'redir.evil.io');
  files.set('redir.evil.io', { location: 'http://127.0.0.1:5951/.well-known/testpilot-verify.txt' });
  assert.equal((await verify(t, ann, org, r.id)).json().verified, false);
  assert.equal(internalHits, 0, 'the internal server was never contacted');
});

test('ISOLATION: org A can\'t see, verify or delete B\'s domains, and B\'s verification never approves A', needsPg, async () => {
  const { t, ann: b, org: B } = await setup();
  const a = await t.user('a@x.io'); const A = (await t.as(a).post('/orgs', { name: 'A' })).json().id;
  const db = await add(t, b, B, 'shared.io'); const da = await add(t, a, A, 'shared.io');
  assert.notEqual(db.instructions.dns.value, da.instructions.dns.value, 'each org gets its own token');
  txt.set('_testpilot-verify.shared.io', [db.instructions.dns.value]);         // only B's token is published
  assert.equal((await verify(t, b, B, db.id)).json().verified, true);
  assert.equal((await verify(t, a, A, da.id)).json().verified, false, 'A can\'t ride on B\'s record');
  assert.equal(await t.domains.approvedForActive(A, 'https://shared.io/'), false);
  for (const r of await Promise.all([t.as(a).get(`/orgs/${B}/domains`), t.as(a).post(`/orgs/${B}/domains`, { host: 'x.io' }), verify(t, a, B, db.id), t.as(a).del(`/orgs/${B}/domains/${db.id}`),
    verify(t, a, A, db.id), t.as(a).del(`/orgs/${A}/domains/${db.id}`), t.as(a).del(`/orgs/${A}/domains/zzz`), verify(t, a, A, 'zzz')])) assert.equal(r.statusCode, 404, r.body);
  assert.equal(await t.domains.approvedForActive(B, 'https://shared.io/'), true, 'B unaffected');
});

test('members can see domains but not add, verify or remove them', needsPg, async () => {
  const { t, ann, org } = await setup();
  const d = await add(t, ann, org, 'member.io');
  await t.as(ann).post(`/orgs/${org}/invites`, { email: 'bob@x.io' }); await t.flush();
  const inv = t.mail.link('bob@x.io', '/accept-invite'); const bob = await t.user('bob@x.io'); await t.as(bob).post('/invites/accept', { token: inv });
  assert.equal((await t.as(bob).get(`/orgs/${org}/domains`)).statusCode, 200);
  for (const r of await Promise.all([t.as(bob).post(`/orgs/${org}/domains`, { host: 'b.io' }), verify(t, bob, org, d.id), t.as(bob).del(`/orgs/${org}/domains/${d.id}`)])) assert.equal(r.statusCode, 403);
});

test('at most 10 checks per domain per hour (we don\'t hammer anyone\'s DNS or site)', needsPg, async () => {
  const { t, ann, org } = await setup();
  const d = await add(t, ann, org, 'hammer.io'); hits.length = 0;
  for (let i = 0; i < 10; i++) assert.equal((await verify(t, ann, org, d.id)).statusCode, 200);
  assert.equal((await verify(t, ann, org, d.id)).statusCode, 429);
  assert.equal(hits.filter(h => h.startsWith('hammer.io')).length, 10);
  t.clock.t += 61 * 60_000; assert.equal((await verify(t, ann, org, d.id)).statusCode, 200);
});

test('re-checks: a removed record keeps verification for 72 h (DNS blips), then it is dropped; restoring it re-verifies', needsPg, async () => {
  const { t, ann, org } = await setup();
  const d = await add(t, ann, org, 'recheck.io');
  txt.set('_testpilot-verify.recheck.io', [d.instructions.dns.value]); await verify(t, ann, org, d.id);
  txt.delete('_testpilot-verify.recheck.io');
  t.clock.t += 25 * 3_600_000; assert.equal(await t.domains.recheckDue(), 1);
  let row = (await t.as(ann).get(`/orgs/${org}/domains`)).json()[0];
  assert.equal(row.verified, true); assert.ok(row.failingSince); assert.match(row.lastError, /no TXT record/);
  assert.equal(await t.domains.approvedForActive(org, 'https://recheck.io/'), true, 'still inside the grace period');
  t.clock.t += 73 * 3_600_000;
  assert.equal(await t.domains.approvedForActive(org, 'https://recheck.io/'), false, 'stale check -> re-checked before the run -> grace over -> refused');
  row = (await t.as(ann).get(`/orgs/${org}/domains`)).json()[0]; assert.equal(row.verified, false);
  txt.set('_testpilot-verify.recheck.io', [d.instructions.dns.value]);
  assert.equal((await verify(t, ann, org, d.id)).json().verified, true);
  row = (await t.as(ann).get(`/orgs/${org}/domains`)).json()[0]; assert.equal(row.failingSince, null);
});
