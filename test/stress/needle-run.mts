// Runs TestPilot's API testing at full strength against NeedleBank and prints every finding + the server state afterwards.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { executeApiRun } from '../../src/api-testing/job.ts';
const PORT = 7710, BASE = `http://127.0.0.1:${PORT}`;
const srv = spawn('node', ['test/stress/needlebank.mjs'], { env: { ...process.env, PORT: String(PORT) }, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 600));
const login = (n: string, user: string) => ({ name: n, kind: 'login', value: JSON.stringify({ url: '/auth/login', body: { username: user, password: user + '-pw' }, tokenPath: 'token' }) });
const out = mkdtempSync(join(tmpdir(), 'nb-')); const t0 = Date.now();
const run: any = await executeApiRun({ kind: 'api', url: BASE, specText: await (await fetch(BASE + '/openapi.json')).text(), identities: [login('alice', 'alice'), login('bob', 'bob')],
  approvedHosts: [{ host: '127.0.0.1', includeSubdomains: false }], guard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] }, aggressive: true, allowDelete: true, rateLimitProbe: true } as any,
  { id: '00000000-0000-0000-0000-0000000000b1', findings: [], requests: [], pagesVisited: [], artifacts: [] } as any, out);
const res = { sec: (Date.now() - t0) / 1000, status: run.status, error: run.error, findings: run.findings.map((f: any) => `${f.severity}|${f.type}|${String(f.url ?? '').replace(BASE, '')}|${f.message}`),
  state: await (await fetch(BASE + '/__state')).json(), out };
writeFileSync('/tmp/needle.json', JSON.stringify(res, null, 1)); srv.kill(); process.exit(0);
