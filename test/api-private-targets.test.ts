// SCOPE-20 bug 4: API runs follow the website rule for private addresses. They are reachable only when the server allows
// them (ALLOW_PRIVATE_TARGETS=1 -> config.allowPrivate) AND the API under test is itself private. A public API never unlocks them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { executeApiRun, privateAddressesAllowed } from '../src/api-testing/job.js';

const SPEC = JSON.stringify({ openapi: '3.0.0', info: { title: 'Local', version: '1' }, paths: { '/ping': { get: { responses: { 200: { description: 'ok' } } } } } });

async function localApi() {
  let hits = 0;
  const srv = http.createServer((req, res) => { hits++; res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  return { base: `http://127.0.0.1:${(srv.address() as any).port}`, hits: () => hits, close: () => new Promise(r => srv.close(r)) };
}
const runAgainst = (url: string, allowPrivate: boolean | undefined) => executeApiRun({ kind: 'api', url, specText: SPEC, identities: [], approvedHosts: [], allowPrivate, maxRequests: 20 } as any,
  { id: '00000000-0000-0000-0000-0000000000d4', findings: [], requests: [], pagesVisited: [], artifacts: [] } as any, mkdtempSync(join(tmpdir(), 'apt-')));

test('the rule: allowed only when the server allows it and the API itself is private', async () => {
  assert.equal(await privateAddressesAllowed({ url: 'http://localhost:3000', allowPrivate: true } as any), true);
  assert.equal(await privateAddressesAllowed({ url: 'http://127.0.0.1:3000', allowPrivate: true } as any), true);
  assert.equal(await privateAddressesAllowed({ url: 'http://localhost:3000', allowPrivate: false } as any), false, 'server does not allow it');
  assert.equal(await privateAddressesAllowed({ url: 'http://localhost:3000' } as any), false, 'off unless set');
  const publicDns = { lookupFn: async () => ['93.184.216.34'] };
  assert.equal(await privateAddressesAllowed({ url: 'https://api.example.com', allowPrivate: true, guard: publicDns } as any), false, 'a public API never unlocks private addresses');
});

test('a local API is tested when the server allows private addresses, and blocked when not', async () => {
  const api = await localApi();
  try {
    await runAgainst(api.base, false);
    assert.equal(api.hits(), 0, 'blocked by default: nothing reached the local API');
    const r = await runAgainst(api.base, true);
    assert.ok(api.hits() > 0, 'with ALLOW_PRIVATE_TARGETS the local API is reached');
    assert.ok(!r.findings.some((f: any) => /blocked|private/i.test(f.message) && f.severity !== 'info'), JSON.stringify(r.findings.slice(0, 3)));
  } finally { await api.close(); }
});
