/** Phase 6 step 5: the GitLab CI / Bitbucket Pipelines templates are valid YAML, fetch the server's CI script, honour the
 *  sha256 pin, and pass the CI script's exit codes through. (The CI script's own behaviour is covered by ci-script.test.ts.) */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs'; import { spawn } from 'node:child_process'; import { createHash } from 'node:crypto';
import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { parse } from 'yaml';
import { needsPg } from './helpers/pg.js'; import { platform } from './helpers/platform.js';

const gl = parse(readFileSync('integrations/gitlab-ci/testpilot.gitlab-ci.yml', 'utf8'));
const bb = parse(readFileSync('integrations/bitbucket/bitbucket-pipelines.yml', 'utf8'));
const scripts = { gitlab: gl.testpilot.script as string[], bitbucket: bb.pipelines['pull-requests']['**'][0].step.script as string[] };
// async (NOT spawnSync): the TestPilot server under test runs in this same process and must keep answering
const run = (lines: string[], env: Record<string, string>) => new Promise<{ status: number | null; stdout: string; stderr: string }>(res => {
  const p = spawn('sh', ['-c', lines.join('\n')], { cwd: mkdtempSync(join(tmpdir(), 'ci-')), env: { PATH: process.env.PATH!, ...env } });
  let stdout = '', stderr = ''; p.stdout.on('data', d => stdout += d); p.stderr.on('data', d => stderr += d);
  const timer = setTimeout(() => p.kill('SIGKILL'), 60_000); p.on('close', status => { clearTimeout(timer); res({ status, stdout, stderr }); });
});

test('ci templates: structure (MR / PR pipelines only, no checkout, node image)', () => {
  assert.deepEqual(gl.testpilot.rules, [{ if: '$CI_PIPELINE_SOURCE == "merge_request_event"' }]);
  assert.equal(gl.testpilot.variables.GIT_STRATEGY, 'none'); assert.match(gl.testpilot.image, /^node:22/);
  assert.equal(bb.pipelines['pull-requests']['**'][0].step.clone.enabled, false);
  for (const [h, s] of Object.entries(scripts)) assert.ok(s.some(l => l.startsWith('node testpilot-ci.mjs --project "$TESTPILOT_PROJECT"')), h);
});

test('ci templates: script served by the server, sha pin enforced, exit codes passed through', needsPg, async () => {
  const port = 4977, base = `http://127.0.0.1:${port}`;
  const t = await platform({ appUrl: base } as any); await t.app.listen({ port, host: '127.0.0.1' });
  try {
    const res = await fetch(`${base}/ci/testpilot-ci.mjs`); const body = Buffer.from(await res.arrayBuffer());
    assert.equal(res.status, 200, 'public, no login');
    assert.ok(body.equals(readFileSync('integrations/github-action/testpilot-ci.mjs')));
    const sha = createHash('sha256').update(body).digest('hex'); assert.equal(res.headers.get('x-content-sha256'), sha);
    const u = await t.user('ci@x.io'); const org = (await t.as(u).post('/orgs', { name: 'CI' })).json().id;
    const key = (await t.as(u).post(`/orgs/${org}/keys`, { name: 'ci' })).json(); const k = key.key ?? key.token ?? key.secret;
    const env = { TESTPILOT_URL: base, TESTPILOT_KEY: k, TESTPILOT_PROJECT: '00000000-0000-4000-8000-000000000000' };
    for (const [h, s] of Object.entries(scripts)) {
      assert.equal((await run(s, { TESTPILOT_URL: base })).status, 2, `${h}: missing settings → 2`);
      const bad = await run(s, { ...env, TESTPILOT_CI_SHA256: 'f'.repeat(64) });
      assert.equal(bad.status, 2, `${h}: wrong pin → 2`); assert.ok(!/projects\//.test(bad.stderr + bad.stdout), `${h}: script never ran with a wrong pin`);
      const ok = await run(s, { ...env, TESTPILOT_CI_SHA256: sha });
      assert.equal(ok.status, 2, `${h}: pinned script ran; unknown project → 2`); assert.match(ok.stderr, /POST \/v1\/projects\/0{8}-.* -> 404/, h + ': ' + ok.stderr);
      assert.equal((await run(s, { ...env, TESTPILOT_URL: 'http://127.0.0.1:1' })).status, 2, `${h}: server unreachable → 2`);
    }
  } finally { await t.app.close(); }
});
