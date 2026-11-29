/** Phase 12: schedules, alerts (change-only, outbox, signed webhooks), uptime, badge. Local servers only. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import http from 'node:http'; import { createHmac } from 'node:crypto';
import { needsPg } from './helpers/pg.js';
import { platform } from './helpers/platform.js';
import { AlwaysOn } from '../src/alwayson/service.js';

async function setup() {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('ao@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'Shop <b>', config: { url: 'http://127.0.0.1:6811/', maxPages: 1 } })).json();
  const mem = await t.user('mem@x.io'); await t.db.query(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`, [org, mem.id]);
  const ao = new AlwaysOn(t.db, t.secretBox, { appUrl: 'https://tp.test', guard: { allowPrivate: true } });
  return { t, u, mem, org, p, ao, base: `/orgs/${org}/projects/${p.id}` };
}

test('schedules: owner-only, validated, due runs start once (several schedulers), next time moves on', needsPg, async () => {
  const { t, u, mem, org, p, ao, base } = await setup();
  try {
    assert.equal((await t.as(mem).put(base + '/schedule', { everyMinutes: 60 })).statusCode, 403);
    for (const bad of [5, 59, 20000, 'x', 1.5]) assert.equal((await t.as(u).put(base + '/schedule', { everyMinutes: bad })).statusCode, 400, String(bad));
    assert.equal((await t.as(u).put(base + '/schedule', { everyMinutes: 60 })).statusCode, 200);
    await t.db.query(`UPDATE project_schedules SET next_at = now() - interval '1 minute'`);
    let started = 0; const start = async () => { started++; await new Promise(r => setTimeout(r, 100)); };
    const [a, b] = await Promise.all([ao.runDueSchedules(start), ao.runDueSchedules(start)]);
    assert.equal(a + b, 1); assert.equal(started, 1, 'one run, not two');
    assert.ok(new Date((await t.as(u).get(base + '/schedule')).json().schedule.next_at) > new Date(Date.now() + 50 * 60_000));
    await t.db.query(`UPDATE project_schedules SET next_at = now() - interval '1 minute'`);
    await ao.runDueSchedules(async () => { throw new Error('At most 10 runs'); });
    assert.match((await t.as(u).get(base + '/schedule')).json().schedule.last_error, /At most 10/);
    void org; void p;
  } finally { await t.app.close(); }
});

test('alerts: validated channels, masked lists, change-only, signed webhook delivery with retries, no site content', needsPg, async () => {
  const { t, u, mem, org, p, ao, base } = await setup();
  const got: Array<{ h: any; b: string }> = []; let fail = 1;
  const hook = http.createServer((q, s) => { let b = ''; q.on('data', d => b += d); q.on('end', () => { if (fail-- > 0) { s.statusCode = 500; return s.end(); } got.push({ h: q.headers, b }); s.end('ok'); }); });
  await new Promise<void>(r => hook.listen(6812, '127.0.0.1', r));
  try {
    for (const bad of [{ kind: 'slack', target: 'https://evil.example/services/x' }, { kind: 'webhook', target: 'http://127.0.0.1:6812/h' }, { kind: 'webhook', target: 'https://u:p@x.test/' }, { kind: 'email', target: 'nope' }, { kind: 'whatsapp', target: '+919876543210' }, { kind: 'sms', target: 'x' }])
      assert.equal((await t.as(u).post(base + '/alerts', bad)).statusCode, 400, JSON.stringify(bad));
    assert.equal((await t.as(mem).post(base + '/alerts', { kind: 'email', target: 'a@b.co' })).statusCode, 403);
    // https is required for webhooks; the test server is http, so the channel is added directly with an http target
    const w = await ao.addChannel(org, p.id, { kind: 'webhook', target: 'https://hooks.test/x' });
    await t.db.query(`UPDATE alert_channels SET target_enc = $2 WHERE id = $1`, [w.id, t.secretBox.seal('alert:' + w.id, { target: 'http://127.0.0.1:6812/h', secret: w.signingSecret })]);
    const list = (await t.as(mem).get(base + '/alerts')).json().channels; assert.equal(list[0].label, 'hooks.test (webhook)'); assert.ok(!JSON.stringify(list).includes(w.signingSecret!));
    assert.equal(await ao.report(org, p.id, 'runs', 'ok', {}), 0, 'a first OK is not news');
    assert.equal(await ao.report(org, p.id, 'runs', 'failing', { counts: '3 serious issue(s)', runId: '00000000-0000-0000-0000-000000000001' }), 1);
    assert.equal(await ao.report(org, p.id, 'runs', 'failing', {}), 0, 'still failing: no second alert');
    assert.equal(await ao.deliverDue(), 0, 'first attempt fails (HTTP 500)');
    assert.equal(await ao.deliverDue(), 0, 'backing off: not due yet');
    await t.db.query(`UPDATE alert_outbox SET next_at = now()`); assert.equal(await ao.deliverDue(), 1);
    const { h, b } = got[0]; const body = JSON.parse(b);
    assert.equal(body.event, 'failing'); assert.equal(body.project.name, 'Shop <b>');
    assert.equal(h['x-testpilot-signature'], 'sha256=' + createHmac('sha256', w.signingSecret!).update(h['x-testpilot-timestamp'] + '.' + b).digest('hex'));
    assert.equal(await ao.report(org, p.id, 'runs', 'ok', {}), 1, 'recovered'); await ao.deliverDue(); assert.equal(JSON.parse(got[1].b).event, 'recovered');
    // a run that finished: reportRun reads its status
    assert.equal((await t.as(u).post(`${base}/alerts/${w.id}/test`)).statusCode, 202); await ao.deliverDue(); assert.equal(JSON.parse(got[2].b).event, 'test');
    const o2 = await t.user('o2@x.io'); assert.equal((await t.as(o2).get(base + '/alerts')).statusCode, 404);
  } finally { hook.close(); await t.app.close(); }
});

test('uptime: stays on the site; down after 2 failures (alert), up again (alert); badge is public by token only', needsPg, async () => {
  const { t, u, org, p, ao, base } = await setup();
  let up = true; const site = http.createServer((_q, s) => { s.statusCode = up ? 200 : 503; s.end('x'); }); await new Promise<void>(r => site.listen(6811, '127.0.0.1', r));
  try {
    assert.equal((await t.as(u).post(base + '/uptime', { path: 'http://127.0.0.2:6811/', everySec: 60 })).statusCode, 400, 'other site');
    assert.equal((await t.as(u).post(base + '/uptime', { path: '/', everySec: 10 })).statusCode, 400, 'too often');
    const c = (await t.as(u).post(base + '/uptime', { path: '/health', everySec: 60 })).json();
    await ao.addChannel(org, p.id, { kind: 'email', target: 'ops@x.io' });
    const due = () => t.db.query(`UPDATE uptime_checks SET next_at = now()`);
    const queued = async () => (await t.db.query(`SELECT payload->>'kind' AS k FROM alert_outbox ORDER BY id`)).rows.map(r => r.k);
    assert.equal(await ao.runDueUptime(), 1); up = false; await due(); await ao.runDueUptime();
    assert.deepEqual(await queued(), [], 'one failure is a blip'); await due();
    await ao.runDueUptime();
    assert.deepEqual(await queued(), ['failing']); up = true; await due(); await ao.runDueUptime(); assert.deepEqual(await queued(), ['failing', 'recovered']);
    const hist = (await t.as(u).get(`${base}/uptime/${c.id}`)).json(); assert.equal(hist.checks30d, 4); assert.equal(hist.uptime30d, 50);
    assert.equal((await t.app.inject({ url: '/badge/nottoken.svg' })).statusCode, 404);
    const tok = (await t.as(u).post(base + '/badge', {})).json().token;
    const b = await t.app.inject({ url: `/badge/${tok}.svg` }); assert.equal(b.statusCode, 200); assert.match(b.body, /uptime: 50\.00%/); assert.match(String(b.headers['content-security-policy']), /default-src 'none'/);
    const tok2 = (await t.as(u).post(base + '/badge', { rotate: true })).json().token; assert.notEqual(tok2, tok);
    assert.equal((await t.app.inject({ url: `/badge/${tok}.svg` })).statusCode, 404, 'old token revoked');
  } finally { site.close(); await t.app.close(); }
});
