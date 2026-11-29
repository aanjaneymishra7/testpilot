/** Round 26 fixes: JSON-aware scrub, report size caps, run AI reservation refund and "allowance used up". */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { scrubPatterns } from '../../src/engine/redact.js';
import { renderReport, REPORT_LIMITS, type ReportTest } from '../../src/report/run-report.js';
import { reserveRunAi, refundRunAi, takeAiQuota, RUN_AI_LIMITS } from '../../src/ai/routes.js';
import { freshDb, needsPg } from '../helpers/pg.js';

test('scrub: secret JSON fields are replaced (also in cut-off JSON); other fields kept', () => {
  const o = scrubPatterns('{"refresh_token":"abcDEF123","name":"Asha","otp" : "483920","nested":{"password":"hunter2"}}');
  assert.ok(!/abcDEF123|483920|hunter2/.test(o), o); assert.match(o, /"name":"Asha"/);
  assert.ok(!scrubPatterns('{"id":1,"access_token":"eyQpartialTok').includes('eyQpartialTok'), 'cut-off value');
});

test('report: rows and issues are capped, failed tests listed first, counts stay true', () => {
  const tests: ReportTest[] = Array.from({ length: REPORT_LIMITS.rows + 500 }, (_, i) => ({ name: 'T' + i, what: 'w', status: i === REPORT_LIMITS.rows + 499 ? 'fail' : 'pass', notes: i === REPORT_LIMITS.rows + 499 ? [{ severity: 'major', message: 'LAST-FAIL' }] : [] }));
  const issues = Array.from({ length: REPORT_LIMITS.issues + 10 }, (_, i) => ({ severity: 'minor', type: 'x', message: 'issue ' + i }));
  const html = renderReport({ kind: 'Website', target: 't', runId: 'r', when: 'n' }, tests, issues);
  assert.ok(html.includes('LAST-FAIL'), 'a failure beyond the cap is still shown');
  assert.match(html, /…and 500 more test\(s\)/); assert.match(html, /…and 10 more issue\(s\)/);
  assert.match(html, new RegExp(`<b>${REPORT_LIMITS.rows + 500}</b>tests`));
  assert.ok(html.length < 3_000_000, 'bounded size: ' + html.length);
});

test('run AI: reserve, give back what was not used, deny clearly when used up', needsPg, async () => {
  const db = await freshDb({ migrate: true });
  const org = (await db.query(`INSERT INTO orgs (name) VALUES ('q') RETURNING id`)).rows[0].id;
  const count = async () => (await db.query(`SELECT count(*)::int n FROM ai_usage WHERE org_id = $1 AND kind = 'run'`, [org])).rows[0].n;
  const r = await reserveRunAi(db, org, { plan: undefined }, { k: 1 });
  assert.equal(r?.denied, false); assert.equal(await count(), r!.reserved);
  assert.equal(await refundRunAi(db, org, r!.reserved, 3), r!.reserved - 3); assert.equal(await count(), 3, 'only what was used stays counted');
  assert.equal(await refundRunAi(db, org, 10, undefined), 0, 'unknown usage keeps the reservation');
  assert.equal(await refundRunAi(db, org, 10, -5 as any), 10 - 0, 'negative usage is clamped');
  await takeAiQuota(db, org, 'run', RUN_AI_LIMITS.perOrgPerHour, RUN_AI_LIMITS.perOrgPerHour - await count());   // use up the rest
  const d = await reserveRunAi(db, org, {}, { k: 1 });
  assert.deepEqual(d, { reserved: 0, denied: true });
  assert.equal(await reserveRunAi(db, org, {}, undefined), undefined, 'no AI on the server: nothing reserved');
});
