/** The public landing page (deploy/landing) and the Caddy site block setup.sh adds for --landing-domain. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const page = readFileSync('deploy/landing/index.html', 'utf8');
const setup = readFileSync('deploy/setup.sh', 'utf8');

test('landing page: no leftover template placeholders, mobile-ready, real contact address', () => {
  assert.doesNotMatch(page, /\{\{\s*[\w.$]+\s*\}\}|\[YOUR|<x-dc|<sc-for|support\.js/);
  assert.match(page, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(page, /href="mailto:betasupport@testpilot\.ai\.id"/);
  assert.equal((page.match(/<h3 /g) || []).length, 11, '8 checks + 3 steps');
});

test('landing page: sign-up and log-in go to the app, the invite form goes to the Google Form', () => {
  for (const m of page.matchAll(/href="([^"#][^"]*)"/g)) {
    const href = m[1];
    if (/^(https:\/\/fonts\.)|^mailto:|^\/$/.test(href)) continue;
    assert.match(href, /^https:\/\/(app\.testpilot\.ai\.id\/(signup|login)|docs\.google\.com\/forms\/)/, `unexpected link ${href}`);
  }
  assert.match(page, /<form (id="join" )?action="https:\/\/docs\.google\.com\/forms\/d\/e\/[^"]+\/viewform"/);
  assert.match(page, /<input id="site" name="entry\.1784148138" type="url" required/);
  assert.ok((page.match(/https:\/\/app\.testpilot\.ai\.id\/signup/g) || []).length >= 3);
});

test('landing page: the header "Join the beta" button goes to the invite form on the page, not to sign-up', () => {
  const btn = /<a href="([^"]+)"[^>]*>Join the beta<\/a>/.exec(page);
  assert.ok(btn, 'the header button exists');
  assert.equal(btn![1], '#join');
  assert.match(page, /<form id="join" action="https:\/\/docs\.google\.com\/forms\//, 'the anchor is the invite form');
  assert.match(page, /getElementById\('site'\)[^]*focus\(/, 'the website box gets the cursor');
});

test('Caddy: the landing block is valid, serves the landing folder on the domain and www, and leaves the app block alone', { skip: spawnSync('caddy', ['version']).status !== 0 && 'caddy not installed' }, () => {
  // Same steps as setup.sh: append the landing block, then fill in the app domain and email.
  assert.match(setup, /sed "s\|__LANDING__\|\$LANDING\|g" "\$APP\/deploy\/Caddyfile\.landing" >> \/etc\/caddy\/Caddyfile/);
  const conf = readFileSync('deploy/Caddyfile', 'utf8')
    + readFileSync('deploy/Caddyfile.landing', 'utf8').replaceAll('__LANDING__', 'example.com');
  const file = join(mkdtempSync(join(tmpdir(), 'tp-caddy-')), 'Caddyfile');
  writeFileSync(file, conf.replace('__DOMAIN__', 'app.example.com').replace('__EMAIL__', 'ops@example.com'));
  const r = spawnSync('caddy', ['adapt', '--config', file, '--adapter', 'caddyfile'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const routes = JSON.parse(r.stdout).apps.http.servers.srv0.routes as any[];
  const hostsOf = (rt: any) => rt.match[0].host.sort().join(',');
  const landing = routes.find(rt => hostsOf(rt) === 'example.com,www.example.com');
  const app = routes.find(rt => hostsOf(rt) === 'app.example.com');
  assert.ok(landing && app, JSON.stringify(routes.map(hostsOf)));
  const lj = JSON.stringify(landing);
  assert.match(lj, /"root":"\/opt\/testpilot\/deploy\/landing"/);
  assert.match(lj, /"handler":"file_server"/);
  assert.doesNotMatch(lj, /reverse_proxy/);
  assert.match(JSON.stringify(app), /"handler":"reverse_proxy".*127\.0\.0\.1:4000/);
});

test('setup.sh: --landing-domain is validated, must differ from the app domain, and is remembered for re-runs', () => {
  assert.match(setup, /--landing-domain\) LANDING=/);
  assert.match(setup, /\[ "\$LANDING" != "\$DOMAIN" \] \|\| die/);
  assert.match(setup, /grep '\^TP_LANDING_DOMAIN=' "\$ENVF"/);
  assert.match(setup, /setkv TP_LANDING_DOMAIN "\$LANDING"/);
});
