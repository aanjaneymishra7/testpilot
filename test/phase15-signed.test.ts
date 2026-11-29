import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { platform } from './helpers/platform.js';
import { needsPg } from './helpers/pg.js';
import { signedFileUrl } from '../src/codehost/signed-files.js';
import { commentBody } from '../src/codehost/core.js';

test('signed diff links: valid only for registered images, right signature, not expired', needsPg, async () => {
  const t = await platform({ allowPrivateTargets: true } as any);
  try {
    const u = await t.user('o@x.io'); const org = (await t.as(u).post('/orgs', { name: 'O' })).json().id;
    const p = (await t.as(u).post(`/orgs/${org}/projects`, { name: 'P', config: { url: 'http://127.0.0.1:6841/', maxPages: 1 } })).json();
    const run = (await t.as(u).post(`/orgs/${org}/projects/${p.id}/runs`)).json().id;
    mkdirSync(join(t.outRoot, run, 'visual'), { recursive: true });
    for (const n of ['visual/home-diff.png', 'report.html']) { writeFileSync(join(t.outRoot, run, n), 'PNGDATA');
      await t.db.query(`INSERT INTO run_files (run_id, org_id, name, size, content_type) VALUES ($1,$2,$3,7,'image/png')`, [run, org, n]); }
    writeFileSync(join(t.outRoot, run, 'visual', 'other-diff.png'), 'X');   // on disk but not registered
    const get = (url: string) => t.app.inject({ method: 'GET', url: url.replace(/^https?:\/\/[^/]+/, '') });
    const good = signedFileUrl(t.secretBox, 'https://tp.test', run, 'visual/home-diff.png');
    const r = await get(good); assert.equal(r.statusCode, 200); assert.equal(r.body, 'PNGDATA'); assert.match(String(r.headers['content-security-policy']), /sandbox/);
    assert.equal((await get(good.replace(/sig=.{4}/, 'sig=AAAA'))).statusCode, 404, 'bad signature');
    assert.equal((await get(good.replace('home-diff', 'other-diff'))).statusCode, 404, 'signature bound to name');
    assert.equal((await get(signedFileUrl(t.secretBox, 'https://tp.test', run, 'visual/other-diff.png'))).statusCode, 404, 'not registered');
    assert.equal((await get(signedFileUrl(t.secretBox, 'https://tp.test', run, 'report.html'))).statusCode, 404, 'only images');
    assert.equal((await get(signedFileUrl(t.secretBox, 'https://tp.test', run, 'visual/home-diff.png', Date.now() - 8 * 864e5))).statusCode, 404, 'expired');
  } finally { await t.app.close(); }
});

test('PR comment: images only when given; fork note shown', () => {
  const s = (x: string) => x;
  assert.ok(commentBody(s, 'd', [], false, 'https://r', undefined, ['https://i/1']).includes('https://i/1'));
  assert.ok(!commentBody(s, 'd', [], true, 'https://r', undefined, []).includes('Visual changes'));
});

test('extension: MV3, minimal permissions, no remote code', () => {
  const m = JSON.parse(readFileSync('extension/manifest.json', 'utf8'));
  assert.equal(m.manifest_version, 3);
  assert.ok(!(m.permissions ?? []).some((x: string) => ['<all_urls>', 'cookies', 'webRequest', 'history', 'scripting'].includes(x)), JSON.stringify(m.permissions));
  const js = readFileSync('extension/popup.js', 'utf8');
  assert.ok(!/\beval\(|new Function|innerHTML\s*=/.test(js), 'no eval / innerHTML');
});
