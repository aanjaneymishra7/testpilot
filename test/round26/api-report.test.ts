// PoC: API-issued secrets in JSON responses survive evidence redaction and land in TestPilot-report.html / api-findings.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeApiRun } from '../../src/api-testing/job.ts';

test('R26: secret JSON fields in API responses never reach the report, findings or Postman files', async () => {
  const srv = http.createServer((req, res) => { res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ refresh_token: 'LEAKrefreshwordsonly', password: 'LEAKpasswordhunter', otp: '483920' })); });
  await new Promise<void>(r => srv.listen(6401, '127.0.0.1', r));
  const spec = JSON.stringify({ openapi: '3.0.0', info: { title: 't', version: '1' }, paths: { '/account': { get: { security: [], responses: { '200': { description: 'ok' } } } } } });
  const out = await mkdtemp(join(tmpdir(), 'bi26-'));
  const run: any = { id: '00000000-0000-0000-0000-000000000001', findings: [], requests: [], pagesVisited: [], artifacts: [] };
  try {
    await executeApiRun({ kind: 'api', url: 'http://127.0.0.1:6401', specText: spec, identities: [], approvedHosts: [{ host: '127.0.0.1', includeSubdomains: false }], guard: { allowPrivate: true, treatAsPublic: ['127.0.0.1'] } }, run, out);
    const dir = join(out, run.id); const files = await readdir(dir); console.log('files', files, 'status', run.status, run.error ?? '');
    const html = await readFile(join(dir, 'TestPilot-report.html'), 'utf8');
    const json = await readFile(join(dir, 'api-findings.json'), 'utf8').catch(() => '');
    console.log('html has refresh_token value:', html.includes('LEAKrefreshwordsonly'), ' password:', html.includes('LEAKpasswordhunter'), ' otp:', html.includes('483920'));
    console.log('findings.json has value:', json.includes('LEAKrefreshwordsonly'));
    const all = (await Promise.all(files.filter(f => !f.endsWith('.pdf')).map(f => readFile(join(dir, f), 'utf8')))).join('\n');
    for (const v of ['LEAKrefreshwordsonly', 'LEAKpasswordhunter', '483920']) assert.ok(!all.includes(v), 'secret in a run file: ' + v);
    assert.ok(files.includes('TestPilot-report.pdf') && html.includes('[REDACTED]'), 'report still made, with the values replaced');
  } finally { srv.close(); }
});
