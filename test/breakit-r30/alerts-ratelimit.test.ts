/** Round 30 break-it: the 5-test-alerts-per-project-per-hour limit can be bypassed. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { needsPg } from '../helpers/pg.js';
import { platform } from '../helpers/platform.js';

async function setup() {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('rl@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
  const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6899/', maxPages: 1 } })).json();
  return { t, u, org, base: `/orgs/${org}/projects/${p.id}` };
}
const queuedTests = async (t: any) => (await t.db.query(`SELECT count(*)::int n FROM alert_outbox WHERE payload->>'kind' = 'test'`)).rows[0].n;

test('r30: test-alert rate limit bypassed by deleting and re-adding the channel (outbox rows cascade away)', needsPg, async () => {
  const { t, u, base } = await setup();
  try {
    let accepted = 0;
    for (let round = 0; round < 4; round++) {
      const ch = (await t.as(u).post(base + '/alerts', { kind: 'email', target: 'victim@example.com' })).json();
      for (let i = 0; i < 5; i++) if ((await t.as(u).post(`${base}/alerts/${ch.id}/test`)).statusCode === 202) accepted++;
      await t.as(u).del(`${base}/alerts/${ch.id}`);   // pending (unsent) test mails are deleted too, resetting the counter
    }
    assert.ok(accepted <= 5, `${accepted} test alerts to the same address accepted within one hour (limit 5)`);
  } finally { await t.app.close(); }
});

test('r30: test-alert rate limit is check-then-insert without a lock (concurrent requests all pass)', needsPg, async () => {
  const { t, u, base } = await setup();
  try {
    const ch = (await t.as(u).post(base + '/alerts', { kind: 'email', target: 'victim@example.com' })).json();
    const res = await Promise.all(Array.from({ length: 30 }, () => t.as(u).post(`${base}/alerts/${ch.id}/test`)));
    const ok = res.filter((r: any) => r.statusCode === 202).length;
    assert.ok(await queuedTests(t) <= 5 && ok <= 5, `${ok} concurrent test alerts accepted (limit 5)`);
  } finally { await t.app.close(); }
});
