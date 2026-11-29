/** Phase 6 step 3: Bitbucket Cloud adapter against a local stand-in API. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http'; import { createHmac } from 'node:crypto';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';

const TOKEN = 'ATCTT3xFfGN0-bitbucket-token';
const REPO = '{11111111-2222-3333-4444-555555555555}', OTHER = '{99999999-2222-3333-4444-555555555555}';
let proof: any = null; const calls: any[] = [];
const fake = () => http.createServer((q, s) => {
  let b = ''; q.on('data', d => b += d); q.on('end', () => {
    calls.push({ method: q.method, url: q.url, body: b ? JSON.parse(b) : undefined });
    s.setHeader('content-type', 'application/json');
    if (q.headers.authorization !== `Bearer ${TOKEN}`) { s.statusCode = 401; return s.end('{}'); }
    if (q.url === '/2.0/repositories/acme/web') return s.end(JSON.stringify({ uuid: REPO, full_name: 'acme/web', mainbranch: { name: 'main' } }));
    if (q.url === '/2.0/repositories/acme/web/src/main/.testpilot.json') { if (!proof) { s.statusCode = 404; return s.end('{}'); } return s.end(JSON.stringify(proof)); }
    if (q.url === '/2.0/repositories/acme/web/commit/abcdef123456') return s.end(JSON.stringify({ hash: 'abcdef123456' + 'f'.repeat(28) }));
    if (q.url === '/2.0/repositories/acme/web/commit/000000000000') return s.end(JSON.stringify({ hash: 'e'.repeat(40) }));   // lying API: doesn't match
    if (q.method === 'POST' && /\/pullrequests\/\d+\/comments$/.test(q.url!)) return s.end(JSON.stringify({ id: 321 }));
    s.end('{}');
  });
});
const pr = (hash: string, o: { src?: string | null; id?: number } = {}) => ({ repository: { uuid: REPO, full_name: 'acme/web' },
  pullrequest: { id: o.id ?? 3, source: { commit: { hash }, repository: o.src === null ? undefined : { uuid: o.src ?? REPO } }, destination: { repository: { uuid: REPO } } } });

test('bitbucket: link needs proof; HMAC + replay; fork/short-hash rules; build status + one comment', needsPg, async () => {
  const srv = fake(); await new Promise<void>(r => srv.listen(6085, '127.0.0.1', r));
  try {
    const t = await platform({ allowPrivateTargets: true, bitbucketApi: 'http://127.0.0.1:6085/2.0' } as any);
    const u = await t.user('b@x.io'); const org = (await t.as(u).post('/orgs', { name: 'B' })).json().id;
    const pid = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'W', config: { url: 'http://127.0.0.1:9/', maxPages: 1 } })).json().id;
    const link = (b: object) => t.as(u).post(`/orgs/${org}/projects/${pid}/bitbucket`, { repo: 'acme/web', token: TOKEN, ...b });
    assert.equal((await link({})).statusCode, 403);
    for (const bad of [{ repo: '../web' }, { repo: 'acme/..' }, { repo: 'a/b/c' }, { token: 'short' }]) assert.equal((await link(bad)).statusCode, 400, JSON.stringify(bad));
    proof = { project: pid };
    const r = await link({}); assert.equal(r.statusCode, 200, r.body);
    const secret = r.json().webhookSecret; assert.ok(!r.body.includes(TOKEN));
    const row = (await t.db.query(`select token_enc, hook_secret_enc from host_links where host = 'bitbucket'`)).rows[0];
    assert.ok(!row.token_enc.toString('latin1').includes(TOKEN) && !row.hook_secret_enc.toString('latin1').includes(secret), 'stored encrypted');

    const hook = (p: object, uuid: string, ev = 'pullrequest:created', key = secret) => { const raw = JSON.stringify(p);
      return t.app.inject({ method: 'POST', url: '/bitbucket/webhook', payload: raw, headers: { 'content-type': 'application/json', 'x-event-key': ev, 'x-request-uuid': uuid, 'x-hub-signature': 'sha256=' + createHmac('sha256', key).update(raw).digest('hex') } }); };
    assert.equal((await hook(pr('a'.repeat(40)), 'u0', undefined, 'wrong-secret')).statusCode, 401);
    const other = pr('a'.repeat(40)); other.repository.uuid = OTHER;
    assert.equal((await hook(other, 'u0b')).statusCode, 401, 'secret belongs to ONE repo');
    const raw = JSON.stringify(pr('a'.repeat(40)));
    const tampered = await t.app.inject({ method: 'POST', url: '/bitbucket/webhook', payload: raw.replace('"id":3', '"id":4'), headers: { 'content-type': 'application/json', 'x-event-key': 'pullrequest:created', 'x-request-uuid': 'u0c', 'x-hub-signature': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex') } });
    assert.equal(tampered.statusCode, 401, 'signature covers the raw body');
    calls.length = 0;
    assert.match((await hook(pr('a'.repeat(40)), 'u1')).json().status, /^run /);
    assert.equal((await hook(pr('a'.repeat(40)), 'u1')).json().status, 'duplicate ignored');
    assert.equal((await hook(pr('a'.repeat(40)), 'u2', 'pullrequest:updated')).json().status, 'ignored: commit already tested');
    assert.equal((await hook(pr('b'.repeat(40)), 'u3', 'pullrequest:approved')).json().status, 'ignored: event');
    assert.equal((await hook(pr('000000000000'), 'u4')).json().status, 'ignored: no sha', 'resolved hash must start with the short one');
    assert.match((await hook(pr('abcdef123456', { src: null, id: 9 }), 'u5')).json().status, /^run /, 'short hash resolved; unknown source repo');
    assert.match((await hook(pr('c'.repeat(40), { src: OTHER, id: 10 }), 'u6')).json().status, /^run /);
    const runs = (await t.db.query(`select id, github, config from runs order by (github->>'pr')::int`)).rows;
    assert.deepEqual(runs.map((x: any) => [x.github.host, x.github.pr, x.github.sha.slice(0, 12), x.github.fork, !!x.config.untrusted]),
      [['bitbucket', 3, 'aaaaaaaaaaaa', false, false], ['bitbucket', 9, 'abcdef123456', true, true], ['bitbucket', 10, 'cccccccccccc', true, true]]);
    assert.equal(runs[1].github.sha.length, 40);
    assert.ok(calls.some(c => c.method === 'POST' && /commit\/a{40}\/statuses\/build$/.test(c.url) && c.body.state === 'INPROGRESS'));

    const run = runs[0].id;
    await t.db.query(`update runs set status = 'cancelled', finished_at = now(), secrets_enc = null where id = $1`, [run]);
    await t.db.query(`insert into run_diffs (run_id, org_id, key, kind, status) values ($1,$2,'desktop /x@{abc} #5','screenshot','changed')`, [run, org]);
    calls.length = 0; await t.bitbucket.report(run, org);
    await t.db.query(`update runs set status = 'passed', verdict = 'regressions' where id = $1`, [run]); await t.bitbucket.report(run, org);
    assert.deepEqual(calls.map(c => `${c.method} ${c.url.replace(/[0-9a-f]{40}/, 'SHA')} ${c.body?.state ?? ''}`.trim()),
      ['POST /2.0/repositories/acme/web/commit/SHA/statuses/build FAILED', 'POST /2.0/repositories/acme/web/pullrequests/3/comments', 'POST /2.0/repositories/acme/web/commit/SHA/statuses/build FAILED', 'PUT /2.0/repositories/acme/web/pullrequests/3/comments/321'], 'cancelled = never green; one comment, then edited');
    assert.match(calls[1].body.content.raw, /cancelled/);
    const body: string = calls[3].body.content.raw;
    assert.ok(body.includes('@​{abc}') && body.includes('#​5') && !body.includes('@{abc}'), body);
  } finally { srv.close(); }
});
