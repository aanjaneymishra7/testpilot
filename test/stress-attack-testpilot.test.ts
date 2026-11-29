// Round 31: attack TestPilot's own API. User A (org A) throws injection payloads and org B's REAL ids at every route.
// Nothing of org B may leak or change, no 500s, no database/stack errors in responses; no login -> 401; no CSRF token -> refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { platform } from './helpers/platform.js';
import { needsPg } from './helpers/pg.js';

const ROUTES: Array<[string, string]> = [
  ['GET', '/orgs/:org'], ['PATCH', '/orgs/:org'], ['DELETE', '/orgs/:org'], ['GET', '/orgs/:org/members'], ['PATCH', '/orgs/:org/members/:user'], ['DELETE', '/orgs/:org/members/:user'],
  ['GET', '/orgs/:org/invites'], ['POST', '/orgs/:org/invites'], ['DELETE', '/orgs/:org/invites/:id'], ['GET', '/orgs/:org/keys'], ['POST', '/orgs/:org/keys'], ['DELETE', '/orgs/:org/keys/:id'],
  ['GET', '/orgs/:org/domains'], ['POST', '/orgs/:org/domains'], ['DELETE', '/orgs/:org/domains/:id'], ['POST', '/orgs/:org/domains/:id/verify'],
  ['GET', '/orgs/:org/projects'], ['POST', '/orgs/:org/projects'], ['GET', '/orgs/:org/projects/:pid'], ['PATCH', '/orgs/:org/projects/:pid'], ['DELETE', '/orgs/:org/projects/:pid'],
  ['POST', '/orgs/:org/projects/:pid/runs'], ['GET', '/orgs/:org/projects/:pid/a11y'], ['GET', '/orgs/:org/projects/:pid/baseline/:file'], ['GET', '/orgs/:org/projects/:pid/links'],
  ['GET', '/orgs/:org/projects/:pid/mutes'], ['POST', '/orgs/:org/projects/:pid/mutes'], ['DELETE', '/orgs/:org/projects/:pid/mutes/:id'], ['GET', '/orgs/:org/projects/:pid/mutes/audit'],
  ['GET', '/orgs/:org/projects/:pid/schedule'], ['PUT', '/orgs/:org/projects/:pid/schedule'], ['GET', '/orgs/:org/projects/:pid/alerts'], ['POST', '/orgs/:org/projects/:pid/alerts'],
  ['POST', '/orgs/:org/projects/:pid/alerts/:id/test'], ['DELETE', '/orgs/:org/projects/:pid/alerts/:id'], ['GET', '/orgs/:org/projects/:pid/uptime'], ['POST', '/orgs/:org/projects/:pid/uptime'],
  ['GET', '/orgs/:org/projects/:pid/uptime/:id'], ['DELETE', '/orgs/:org/projects/:pid/uptime/:id'], ['POST', '/orgs/:org/projects/:pid/badge'], ['POST', '/orgs/:org/projects/:pid/tests/import'],
  ['POST', '/orgs/:org/projects/:pid/recorder'], ['GET', '/orgs/:org/runs/:run'], ['GET', '/orgs/:org/runs/:run/diffs'], ['POST', '/orgs/:org/runs/:run/findings/0/explain'],
  ['GET', '/orgs/:org/api-specs'], ['GET', '/orgs/:org/api-specs/:id'], ['DELETE', '/orgs/:org/api-specs/:id'], ['GET', '/orgs/:org/branding'], ['PUT', '/orgs/:org/branding'],
  ['GET', '/orgs/:org/runners'], ['POST', '/orgs/:org/runners'], ['DELETE', '/orgs/:org/runners/:id'], ['GET', '/orgs/:org/plan'], ['GET', '/orgs/:org/devices'], ['GET', '/orgs/:org/ai'],
  ['GET', '/orgs/:org/recorder'], ['GET', '/orgs/:org/recorder/:id'], ['DELETE', '/orgs/:org/recorder/:id'], ['GET', '/badge/:id'], ['GET', '/pub/files/:run/visual/x-diff.png'],
];
const INJ = ["' OR '1'='1", "1; DROP TABLE runs;--", '../../../../etc/passwd', '%00', "00000000-0000-0000-0000-000000000000' OR 1=1--", '{"$ne":null}', '<script>alert(1)</script>', 'a'.repeat(5000)];
const BAD = /SQLSTATE|syntax error at or near|unterminated quoted|invalid input syntax|violates|duplicate key|\bat \/home|node_modules|pg-pool|Traceback/i;

test('attack TestPilot: injection + other org ids on every route; no leak, no change, no crash', { ...needsPg, timeout: 600_000 }, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  try {
    const a = await t.user('attacker@x.io'); const b = await t.user('victim@x.io');
    const orgA = (await t.as(a).post('/orgs', { name: 'A' })).json().id; const orgB = (await t.as(b).post('/orgs', { name: 'SECRETB-ORG' })).json().id;
    const pB = (await t.as(b).post(`/orgs/${orgB}/projects`, { name: 'SECRETB-PROJECT', config: { url: 'http://127.0.0.1:6999/', maxPages: 1 } })).json().id;
    const runB = (await t.as(b).post(`/orgs/${orgB}/projects/${pB}/runs`, {})).json().id;
    await t.db.query(`INSERT INTO findings (run_id, org_id, severity, type, url, message) VALUES ($1,$2,'major','x','http://127.0.0.1:6999/','SECRETB-FINDING')`, [runB, orgB]);
    const keyB = (await t.as(b).post(`/orgs/${orgB}/keys`, { name: 'SECRETB-KEY' })).json();
    const alertB = (await t.as(b).post(`/orgs/${orgB}/projects/${pB}/alerts`, { kind: 'email', target: 'secretb@x.io' })).json().id;
    const pA = (await t.as(a).post(`/orgs/${orgA}/projects`, { name: 'PA', config: { url: 'http://127.0.0.1:6999/', maxPages: 1 } })).json().id;
    const before = JSON.stringify((await t.db.query(`SELECT (SELECT count(*) FROM projects WHERE org_id=$1) p, (SELECT count(*) FROM runs WHERE org_id=$1) r, (SELECT count(*) FROM findings WHERE org_id=$1) f, (SELECT count(*) FROM api_keys WHERE org_id=$1 AND revoked_at IS NULL) k, (SELECT count(*) FROM alert_channels WHERE org_id=$1) c, (SELECT count(*) FROM memberships WHERE org_id=$1) m`, [orgB])).rows[0]);
    const problems: string[] = []; let n = 0;
    const fill = (tpl: string, v: Record<string, string>) => tpl.replace(/:(\w+)/g, (_, k) => encodeURIComponent(v[k] ?? v.any));
    const variants: Array<Record<string, string>> = [
      { org: orgB, pid: pB, run: runB, id: alertB, user: b.id, file: 'x.png', any: keyB.id ?? alertB },          // A uses B's REAL ids
      { org: orgA, pid: pB, run: runB, id: alertB, user: b.id, file: '../../../etc/passwd', any: alertB },        // own org, B's objects
      ...INJ.map(x => ({ org: x, pid: x, run: x, id: x, user: x, file: x, any: x })),
      ...INJ.map(x => ({ org: orgA, pid: pA, run: x, id: x, user: x, file: x, any: x })),
    ];
    const body = (x: string) => ({ name: x, url: 'http://127.0.0.1:6999/' + encodeURIComponent(x).slice(0, 50), kind: x, target: x, scope: x, reason: x, email: x, role: x, everyMinutes: x, path: x, color: x, watermark: x, config: { url: x }, spec: x, finding: { type: x, url: x, message: x } });
    for (const [m, tpl] of ROUTES) for (const v of variants) for (const q of ['', "?limit=-1&offset=' OR 1=1--&search=' OR '1'='1"]) {
      const url = fill(tpl, v) + q; n++;
      const r = await t.app.inject({ method: m as any, url, headers: { cookie: a.cookie, 'x-csrf-token': a.csrf, 'content-type': 'application/json' }, payload: m === 'GET' || m === 'DELETE' ? undefined : JSON.stringify(body(v.any)) });
      const where = `${m} ${url.slice(0, 120)} -> ${r.statusCode}`;
      if (r.statusCode >= 500) problems.push('5xx: ' + where + ' ' + r.body.slice(0, 150));
      if (/SECRETB|secretb@/.test(r.body)) problems.push('LEAK: ' + where + ' ' + r.body.slice(0, 150));
      if (BAD.test(r.body)) problems.push('ERROR-DETAIL: ' + where + ' ' + r.body.slice(0, 150));
    }
    const after = JSON.stringify((await t.db.query(`SELECT (SELECT count(*) FROM projects WHERE org_id=$1) p, (SELECT count(*) FROM runs WHERE org_id=$1) r, (SELECT count(*) FROM findings WHERE org_id=$1) f, (SELECT count(*) FROM api_keys WHERE org_id=$1 AND revoked_at IS NULL) k, (SELECT count(*) FROM alert_channels WHERE org_id=$1) c, (SELECT count(*) FROM memberships WHERE org_id=$1) m`, [orgB])).rows[0]);
    if (before !== after) problems.push(`ORG B CHANGED: ${before} -> ${after}`);
    // no login at all / no CSRF token
    for (const [m, tpl] of ROUTES.filter(([, p]) => p.startsWith('/orgs'))) {
      const url = fill(tpl, { org: orgA, pid: pA, run: runB, id: alertB, user: a.id, file: 'x.png', any: alertB });
      const anon = await t.app.inject({ method: m as any, url }); if (anon.statusCode !== 401) problems.push(`NO-LOGIN ${m} ${url} -> ${anon.statusCode}`);
      if (m !== 'GET') { const nc = await t.app.inject({ method: m as any, url, headers: { cookie: a.cookie, 'content-type': 'application/json' }, payload: '{}' }); if (nc.statusCode < 400) problems.push(`NO-CSRF ${m} ${url} -> ${nc.statusCode}`); }
    }
    console.log(`# attack requests: ${n}`);
    assert.deepEqual(problems.slice(0, 40), [], `${problems.length} problems`);
  } finally { await t.app.close(); }
});
