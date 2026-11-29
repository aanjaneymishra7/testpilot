import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { resolveServerAuth, keyMatches, keyWeakness, AuthLimiter } from '../src/api/auth.js';

const KEY = '9f3c1a7e5b2d84f06c9a1e3b7d5f2a8c4e6b0d9f1a3c5e7b9d2f4a6c8e0b1d3f'; // openssl rand -hex 32
const procs: ChildProcess[] = [];
after(() => procs.forEach(p => { try { process.kill(-p.pid!, 'SIGKILL'); } catch {} }));

function start(env: Record<string, string>, args: string[] = []) {
  const p = spawn('npx', ['tsx', 'src/api/server.ts', ...args], { env: { ...process.env, TESTPILOT_API_KEY: '', TP_RUNNER: 'inprocess', ...env }, detached: true });
  procs.push(p);
  let out = '';
  p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
  const exited = new Promise<number | null>(r => p.on('exit', c => r(c)));
  return { p, exited, out: () => out };
}
async function waitUp(port: number) {
  for (let i = 0; i < 60; i++) { try { await fetch(`http://127.0.0.1:${port}/v1/runs`, { headers: { 'x-api-key': KEY } }); return; } catch { await new Promise(r => setTimeout(r, 250)); } }
  throw new Error('server did not start');
}

test('resolveServerAuth: no key and no flag -> refuses', () => assert.throws(() => resolveServerAuth({}, []), /Refusing to start/));
test('resolveServerAuth: short key rejected', () => assert.throws(() => resolveServerAuth({ TESTPILOT_API_KEY: 'abc' }, []), /too weak/));
test('weak keys rejected, random keys accepted', () => {
  for (const k of ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '1234567890123456789012345678901234', 'passwordpasswordpasswordpassword1', 'Xk9!Xk9!Xk9!Xk9!Xk9!Xk9!Xk9!Xk9!Xk9!',
    'MyCompanySecretKeyForTestPilot2026', 'test-key-0123456789abcdef', 'qwertyuiopasdfghjklzxcvbnm123456'])
    assert.ok(keyWeakness(k), k);
  for (const k of [KEY, 'J8xQ2vLm9Rt4Wn7Ys1Kb6Hc3Fd0Gp5Ze', 'tPq7_Vz2-Lm8xWc4Rb9nKs1Yh6Jd3Fg0A']) assert.equal(keyWeakness(k), null, k);
});
test('AuthLimiter: 10 failures/min per IP then blocked 15 min; other IPs unaffected; global cap', () => {
  let now = 0; const l = new AuthLimiter(10, 60_000, 15 * 60_000, 30, () => now);
  for (let i = 0; i < 10; i++) assert.equal(l.fail('1.1.1.1'), false);
  assert.equal(l.fail('1.1.1.1'), true); assert.ok(l.isBlocked('1.1.1.1')); assert.ok(!l.isBlocked('2.2.2.2'));
  now += 14 * 60_000; assert.ok(l.isBlocked('1.1.1.1')); now += 2 * 60_000; assert.ok(!l.isBlocked('1.1.1.1'));
  for (let i = 0; i < 31; i++) l.fail(`10.0.0.${i}`); // spread over many IPs, few each
  assert.ok(l.globalBlocked());
});
test('resolveServerAuth: --insecure-local forces 127.0.0.1 even if HOST set', () =>
  assert.deepEqual(resolveServerAuth({ HOST: '0.0.0.0' }, ['--insecure-local']), { key: null, host: '127.0.0.1', insecureLocal: true, tenants: new Map() }));
test('resolveServerAuth: key wins over flag', () => assert.equal(resolveServerAuth({ TESTPILOT_API_KEY: KEY }, ['--insecure-local']).key, KEY));
test('keyMatches', () => {
  assert.ok(keyMatches(KEY, KEY));
  for (const bad of ['', 'x', KEY + 'x', KEY.slice(0, -1), undefined, ['a'], null]) assert.ok(!keyMatches(bad, KEY), String(bad));
});

test('server exits with an error when started with no key', async () => {
  const s = start({ PORT: '4101' });
  assert.equal(await s.exited, 1);
  assert.match(s.out(), /Refusing to start/);
});

test('with key: every endpoint 401 without/wrong key, works with right key', async () => {
  start({ PORT: '4102', TESTPILOT_API_KEY: KEY });
  await waitUp(4102);
  const u = 'http://127.0.0.1:4102';
  assert.equal((await fetch(u + '/v1/runs', { headers: { 'x-api-key': KEY } })).status, 200, 'right key works');
  const body = JSON.stringify({ url: 'http://127.0.0.1:1/' });
  const routes: Array<[string, string, string?]> = [['GET', '/v1/runs'], ['GET', '/v1/runs/abc'], ['POST', '/v1/runs', body], ['GET', '/nope']];
  for (const [method, path, b] of routes) {
    for (const key of [undefined, 'wrong-key-0123456789', KEY.toUpperCase()]) {
      const h: Record<string, string> = { 'content-type': 'application/json' }; if (key) h['x-api-key'] = key;
      const r = await fetch(u + path, { method, headers: h, body: b });
      assert.ok([401, 429].includes(r.status), `${method} ${path} key=${key} -> ${r.status}`); // 429 once the limiter kicks in: still denied
    }
  }

});

test('--insecure-local: works without key, but not reachable on a non-loopback address', async () => {
  const s = start({ PORT: '4103', HOST: '0.0.0.0' }, ['--insecure-local']);
  await waitUp(4103);
  assert.equal((await fetch('http://127.0.0.1:4103/v1/runs')).status, 200);
  assert.match(s.out(), /insecure-local/);
  const ext = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal);
  if (ext) await assert.rejects(fetch(`http://${ext.address}:4103/v1/runs`, { signal: AbortSignal.timeout(2000) }));
  else console.log('# no non-loopback interface available; skipped external reachability check');
});

test('server: 11th wrong key -> 429 for that IP; a VALID key from the same IP still works (no lockout of real tenants)', async () => {
  start({ PORT: '4104', TESTPILOT_API_KEY: KEY });
  await waitUp(4104);
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) codes.push((await fetch('http://127.0.0.1:4104/v1/runs', { headers: { 'x-api-key': 'wrong' + i } })).status);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(401));
  assert.equal(codes[10], 429); assert.equal(codes[11], 429);
  assert.equal((await fetch('http://127.0.0.1:4104/v1/runs', { headers: { 'x-api-key': KEY } })).status, 200);
  assert.equal((await fetch('http://127.0.0.1:4104/v1/runs', { headers: { 'x-api-key': 'still-wrong' } })).status, 429); // guessers stay blocked
});

test('server: key sent in the URL by mistake never reaches the logs', async () => {
  const s = start({ PORT: '4105', TESTPILOT_API_KEY: KEY });
  await waitUp(4105);
  await fetch(`http://127.0.0.1:4105/v1/runs?x-api-key=${KEY}&page=2`);
  await new Promise(r => setTimeout(r, 300));
  assert.ok(!s.out().includes(KEY), 'key found in logs');
  assert.match(s.out(), /page=2/);
});

test('server: queue cap -> 429 queue_full', async () => {
  start({ PORT: '4106', TESTPILOT_API_KEY: KEY, MAX_PARALLEL: '0', MAX_QUEUE: '2', ALLOW_PRIVATE_TARGETS: '1' });
  await waitUp(4106);
  const post = () => fetch('http://127.0.0.1:4106/v1/runs', { method: 'POST', headers: { 'x-api-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:1/' }) }).then(r => r.status);
  assert.deepEqual([await post(), await post(), await post()], [202, 202, 429]);
});

test('F10 server: tenant B cannot see or list tenant A\'s runs', async () => {
  const KA = '7d1f9c3a5e8b2d4f6a0c9e1b3d5f7a2c4e6b8d0f1a3c5e7b9d2f4a6c8e0b1d3f', KB = 'b4e8a2c6f0d3b7e1a5c9f2d6b0e4a8c3f7d1b5e9a2c6f0d4b8e3a7c1f5d9b2e6';
  start({ PORT: '4107', TESTPILOT_API_KEYS: `acme=${KA},globex=${KB}`, MAX_PARALLEL: '0', ALLOW_PRIVATE_TARGETS: '1' });
  for (let i = 0; i < 60; i++) { try { await fetch('http://127.0.0.1:4107/v1/runs', { headers: { 'x-api-key': KA } }); break; } catch { await new Promise(r => setTimeout(r, 250)); } }
  const u = 'http://127.0.0.1:4107/v1/runs';
  const { id } = await (await fetch(u, { method: 'POST', headers: { 'x-api-key': KA, 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:1/' }) })).json() as any;
  assert.equal((await fetch(`${u}/${id}`, { headers: { 'x-api-key': KA } })).status, 200);
  assert.equal((await fetch(`${u}/${id}`, { headers: { 'x-api-key': KB } })).status, 404, 'other tenant gets 404');
  assert.deepEqual(await (await fetch(u, { headers: { 'x-api-key': KB } })).json(), []);
  assert.equal(((await (await fetch(u, { headers: { 'x-api-key': KA } })).json()) as any[]).length, 1);
});

test('R7: per-tenant quota: one tenant can\'t fill the queue for everyone', async () => {
  const KA = '3c9e7a1f5b2d8e4a6c0f9b3d7e1a5c8f2b6d0e4a9c3f7b1e5d8a2c6f0b4e9d3a', KB = 'e2a6c0f4b8d1e5a9c3f7b0d4e8a2c6f9b3d7e1a5c0f4b8d2e6a9c3f7b1d5e8a0';
  start({ PORT: '4108', TESTPILOT_API_KEYS: `acme=${KA},globex=${KB}`, MAX_PARALLEL: '0', MAX_QUEUED_PER_TENANT: '2', ALLOW_PRIVATE_TARGETS: '1' });
  for (let i = 0; i < 60; i++) { try { await fetch('http://127.0.0.1:4108/v1/runs', { headers: { 'x-api-key': KA } }); break; } catch { await new Promise(r => setTimeout(r, 250)); } }
  const post = (k: string) => fetch('http://127.0.0.1:4108/v1/runs', { method: 'POST', headers: { 'x-api-key': k, 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:1/' }) }).then(r => r.status);
  assert.deepEqual([await post(KA), await post(KA), await post(KA)], [202, 202, 429]);
  assert.equal(await post(KB), 202, 'other tenant unaffected');
});

test('T6: other tenants\' traffic never evicts a smaller tenant\'s finished runs', async () => {
  const KV = '5e1a9c3f7b0d4e8a2c6f1b5d9e3a7c0f4b8d2e6a1c5f9b3d7e0a4c8f2b6d1e5a', KA = 'c8f2b6d0e4a9c3f7b1d5e8a2c6f0b4d9e3a7c1f5b8d2e6a0c4f9b3d7e1a5c8f2b', KB = 'a1c5f9b3d7e2a6c0f4b8d1e5a9c3f7b0d4e8a2c6f1b5d9e3a7c0f4b8d2e6a1c5';
  start({ PORT: '4109', TESTPILOT_API_KEYS: `victim=${KV},atk1=${KA},atk2=${KB}`, MAX_STORED_RUNS: '4', MAX_STORED_PER_TENANT: '3', ALLOW_PRIVATE_TARGETS: '1' });
  for (let i = 0; i < 60; i++) { try { await fetch('http://127.0.0.1:4109/v1/runs', { headers: { 'x-api-key': KV } }); break; } catch { await new Promise(r => setTimeout(r, 250)); } }
  const u = 'http://127.0.0.1:4109/v1/runs';
  const post = async (k: string) => (await (await fetch(u, { method: 'POST', headers: { 'x-api-key': k, 'content-type': 'application/json' }, body: JSON.stringify({ url: 'http://127.0.0.1:1/', maxPages: 1 }) })).json() as any).id;
  const waitDone = async (k: string, id: string) => { for (let i = 0; i < 80; i++) { const r = await (await fetch(`${u}/${id}`, { headers: { 'x-api-key': k } })).json() as any; if (r.status && r.status !== 'queued' && r.status !== 'running') return; await new Promise(res => setTimeout(res, 250)); } };
  const vid = await post(KV); await waitDone(KV, vid);
  for (const k of [KA, KA, KB, KB]) await waitDone(k, await post(k));
  assert.equal((await fetch(`${u}/${vid}`, { headers: { 'x-api-key': KV } })).status, 200, 'victim run survived');
});
