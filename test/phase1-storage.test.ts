/** Phase 1 step 6: storage interface (local disk), shared-folder probe. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path'; import { tmpdir } from 'node:os';
import { LocalStorage, validKey, writeProbe, checkSharedStorage } from '../src/storage/storage.js';
import { needsPg, freshDb } from './helpers/pg.js';

test('local storage: put/get/open/remove; keys validated; never follows symlinks or leaves the root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-st-')); const outside = mkdtempSync(join(tmpdir(), 'tp-out-'));
  writeFileSync(join(outside, 'secret.txt'), 'SECRET');
  const s = new LocalStorage(root);
  await s.put('run-1/report.md', Buffer.from('hello')); assert.equal((await s.get('run-1/report.md'))!.toString(), 'hello');
  const f = (await s.open('run-1/report.md'))!; assert.equal(f.size, 5); await f.close();
  for (const k of ['../x', 'a/../b', '/etc/passwd', 'a//b', 'a\\b', '', 'a/./b', 'x'.repeat(1200)]) { assert.equal(validKey(k), false, k); assert.equal(await s.open(k), null); }
  await assert.rejects(s.put('../escape', Buffer.from('x')));
  mkdirSync(join(root, 'run-2')); symlinkSync(join(outside, 'secret.txt'), join(root, 'run-2', 'link.txt')); symlinkSync(outside, join(root, 'run-3'));
  assert.equal(await s.open('run-2/link.txt'), null, 'symlinked file'); assert.equal(await s.open('run-3/secret.txt'), null, 'symlinked folder');
  assert.equal(await s.get('run-3/secret.txt'), null);
  await s.remove('run-1'); assert.equal(await s.exists('run-1/report.md'), false);
  await s.remove('run-3'); assert.equal((await new LocalStorage(outside).get('secret.txt'))!.toString(), 'SECRET', 'removing a symlink never deletes its target');
});

test('shared-storage probe: a worker writing to a different folder is detected', needsPg, async () => {
  const db = await freshDb({ migrate: true });
  const shared = mkdtempSync(join(tmpdir(), 'tp-sh-')); const other = mkdtempSync(join(tmpdir(), 'tp-ot-'));
  await writeProbe(db, shared, 'web');
  assert.deepEqual(await checkSharedStorage(db, shared), [], 'same folder: fine');
  await db.query(`INSERT INTO storage_probes (host, role, token) VALUES ('worker-b', 'worker', 'abc')`);   // a worker whose files live elsewhere
  new LocalStorage(other).put('.probe/worker-b', Buffer.from('abc'));
  assert.deepEqual(await checkSharedStorage(db, shared), ['worker-b (worker)']);
});

test('round 28: get() reads through the checked handle; exists() does not follow symlinks; old probes are pruned', needsPg, async () => {
  const { pruneProbes } = await import('../src/storage/storage.js');
  const { utimesSync, existsSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'tp-st2-')); const outside = mkdtempSync(join(tmpdir(), 'tp-out2-'));
  writeFileSync(join(outside, 's.txt'), 'S'); mkdirSync(join(root, 'r')); symlinkSync(join(outside, 's.txt'), join(root, 'r', 'l.txt'));
  const s = new LocalStorage(root);
  assert.equal(await s.get('r/l.txt'), null); assert.equal(await s.exists('r/l.txt'), true, 'the link itself exists');
  assert.equal(await s.exists('r/l.txt/x'), false);
  await s.put('r/a.txt', Buffer.from('A'.repeat(100_000))); assert.equal((await s.get('r/a.txt'))!.length, 100_000);
  const db = await freshDb({ migrate: true });
  await writeProbe(db, root, 'web');
  await db.query(`INSERT INTO storage_probes (host, role, token, at) VALUES ('gone', 'worker', 't', now() - interval '2 days')`); await s.put('.probe/gone', Buffer.from('t'));
  await s.put('.probe/orphan-old', Buffer.from('x')); utimesSync(join(root, '.probe', 'orphan-old'), new Date(Date.now() - 2 * 864e5), new Date(Date.now() - 2 * 864e5));
  await s.put('.probe/orphan-new', Buffer.from('x'));
  assert.equal(await pruneProbes(db, root), 1);
  assert.equal(existsSync(join(root, '.probe', 'gone')), false); assert.equal(existsSync(join(root, '.probe', 'orphan-old')), false);
  assert.equal(existsSync(join(root, '.probe', 'orphan-new')), true, 'a just-written probe is kept'); assert.deepEqual(await checkSharedStorage(db, root), []);
});
