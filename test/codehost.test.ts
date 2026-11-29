/** Phase 6 step 1: the shared PR rules are host-scoped (a GitLab repo id never matches a GitHub one), and reporting
 *  only goes to the host the run came from. Uses an in-memory stand-in adapter. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';
import { CodeHostCore, type Adapter, type Link, type Host } from '../src/codehost/core.js';

export function fakeAdapter(host: Host, links: Map<string, Link>) {
  const calls: any[] = []; const comments = new Map<string, string>(); let n = 0;
  const a: Adapter & { calls: any[] } = { host, calls,
    findLink: async k => links.get(k),
    setStatus: async (_l, sha, state, description) => { calls.push({ kind: 'status', sha, state, description }); },
    commentId: async (l, pr) => comments.get(`${l.repoKey}#${pr}`),
    postComment: async (l, pr, body) => { const id = String(++n); comments.set(`${l.repoKey}#${pr}`, id); calls.push({ kind: 'post', pr, body }); return id; },
    editComment: async (_l, pr, id, body) => { calls.push({ kind: 'edit', pr, id, body }); },
    safe: s => '`' + s.replace(/[`\r\n]/g, '') + '`' };
  return a;
}

test('codehost: replay check, superseding and reporting are scoped to the host', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  const u = await t.user('h@x.io'); const org = (await t.as(u).post('/orgs', { name: 'H' })).json().id;
  const pid = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'W', config: { url: 'http://127.0.0.1:9/', maxPages: 1 } })).json().id;
  const core = new CodeHostCore(t.db as any, (t as any).projects, 'https://app.test');
  const link = { orgId: org, projectId: pid, repoKey: '77' };
  const gl = fakeAdapter('gitlab', new Map([['77', link]])), bb = fakeAdapter('bitbucket', new Map([['77', link]]));
  const ev = { sha: 'a'.repeat(40), pr: 5, fork: false };
  assert.match(await core.handle(gl, '77', () => ev), /^run /);
  assert.equal(await core.handle(gl, '77', () => ev), 'ignored: commit already tested', 'replay on the same host');
  assert.match(await core.handle(bb, '77', () => ev), /^run /, 'same repo id + sha on ANOTHER host is a different repo');
  const runs = (await t.db.query(`select id, status, github from runs order by github->>'host'`)).rows;
  assert.deepEqual(runs.map((r: any) => [r.github.host, r.status]), [['bitbucket', 'queued'], ['gitlab', 'queued']], 'bitbucket push did not supersede the gitlab run');
  const glRun = runs.find((r: any) => r.github.host === 'gitlab').id;
  await t.db.query(`update runs set status = 'passed', verdict = 'pass', finished_at = now(), secrets_enc = null where id = $1`, [glRun]);
  await core.report(bb, glRun, org);
  assert.equal(bb.calls.filter(c => c.kind !== 'status' || c.state !== 'pending').length, 0, 'never reported to another host');
  await core.report(gl, glRun, org); await core.report(gl, glRun, org);
  assert.deepEqual(gl.calls.filter(c => c.kind !== 'status' || c.state !== 'pending').map(c => c.kind === 'status' ? c.state : c.kind), ['success', 'post', 'success', 'edit']);
  assert.equal(await core.handle(gl, '99', () => ev), 'ignored: repo not linked');
  assert.equal(await core.handle(gl, '77', () => 'ignored: event'), 'ignored: event');
});
