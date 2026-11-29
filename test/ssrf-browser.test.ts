import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { explore } from '../src/engine/explorer.js';
import { executeRun, newRun } from '../src/engine/run.js';

// The "public" site runs on 127.0.0.2 (treated as public via a test-only hook); internal server on 127.0.0.1.
// So the page is treated as a legit public site; everything it tries to reach on 127.0.0.1/169.254 must be blocked.
let internalHits: string[] = [];
const internal = http.createServer((req, res) => { internalHits.push(req.url!); res.end('<h1>INTERNAL SECRET</h1>'); });
const pub = http.createServer((req, res) => {
  if (req.url === '/go') { res.writeHead(302, { location: 'http://127.0.0.1:9124/redirected-secret' }); return res.end(); }
  if (req.url === '/meta') { res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }); return res.end(); }
  res.end(`<!doctype html><title>Public</title>
    <a href="http://127.0.0.1:9124/admin">admin</a> <a href="/go">go</a> <a href="/meta">meta</a> <a href="file:///etc/passwd">f</a>
    <a href="http://[::ffff:127.0.0.1]:9124/v6">v6</a> <a href="http://2130706433:9124/dec">dec</a>
    <img src="http://127.0.0.1:9124/img.png"><iframe src="http://127.0.0.1:9124/frame"></iframe>
    <script>fetch('http://127.0.0.1:9124/xhr').catch(()=>{}); fetch('http://169.254.169.254/latest/meta-data/').catch(()=>{});
      new Image().src='http://localhost:9124/pixel'; location.hash='x';</script>`);
});
// The "public" site lives on 127.0.0.2 (treated as public for this test only); the internal server on 127.0.0.1.
const deps = { guard: { treatAsPublic: ['127.0.0.2'] } };
before(async () => { await new Promise<void>(r => internal.listen(9124, '127.0.0.1', r)); await new Promise<void>(r => pub.listen(5096, '127.0.0.2', r)); });
after(() => { internal.close(); pub.close(); });

test('browser: links, redirects, images, iframes, fetch, encoded IPs to internal hosts never reach them', async () => {
  internalHits = [];
  const run = newRun();
  await explore({ url: 'http://127.0.0.2:5096/', maxPages: 10, maxActionsPerPage: 0 }, run, deps);
  assert.deepEqual(internalHits, [], 'internal server must receive zero requests');
  assert.ok(run.requests.some(r => r.url === 'http://127.0.0.2:5096/' && r.status === 200), 'public page actually loaded');
  assert.ok(run.pagesVisited.includes('http://127.0.0.2:5096/go'), 'redirecting link was followed to the hop');
  assert.ok(!run.pagesVisited.some(p => /127\.0\.0\.1|169\.254|file:|2130706433|ffff|localhost/.test(p)), 'no internal page visited: ' + run.pagesVisited);
  const blocked = run.findings.filter(f => /blocked by URL guard/.test(f.message)).map(f => f.url).join(' ');
  assert.match(blocked, /127\.0\.0\.1:9124/); assert.match(blocked, /169\.254\.169\.254/);
  assert.ok(!run.requests.some(r => /INTERNAL SECRET/.test(r.responseSample ?? '')), 'no internal content captured');
});

test('start URL pointing at internal address or file:// is refused', async () => {
  for (const url of ['http://127.0.0.1:9124/', 'http://169.254.169.254/', 'file:///etc/passwd', 'http://localhost:9124/']) {
    internalHits = [];
    const r = await executeRun({ url, maxPages: 1, outputDir: '/tmp/tp-ssrf' }, newRun());
    assert.equal(r.status, 'error', url); assert.match(r.error ?? '', /Blocked URL/);
    assert.deepEqual(internalHits, []);
  }
});

test('allowPrivate (CLI default) still lets you test localhost', async () => {
  internalHits = [];
  const run = newRun();
  await explore({ url: 'http://127.0.0.1:9124/', maxPages: 1, maxActionsPerPage: 0, allowPrivate: true }, run, {});
  assert.ok(internalHits.length > 0);
});
