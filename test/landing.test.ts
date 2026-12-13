/** The public landing page (deploy/landing) and the Caddy site block setup.sh adds for --landing-domain. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const page = readFileSync('deploy/landing/index.html', 'utf8');
const setup = readFileSync('deploy/setup.sh', 'utf8');

test('landing page: no leftover template placeholders, mobile-ready, real contact address', () => {
  assert.doesNotMatch(page, /\{\{\s*[\w.$]+\s*\}\}|\[YOUR|<x-dc|<sc-for|support\.js/);
  assert.match(page, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(page, /href="mailto:betasupport@testpilot\.ai\.id"/);
  assert.equal((page.match(/<h3[ >]/g) || []).length, 11, '8 checks + 3 steps');
});

test('landing page: every link goes to sign-up or log-in in the app (open sign-up, SCOPE-19)', () => {
  for (const m of page.matchAll(/<a [^>]*href="([^"#][^"]*)"/g)) {   // links people click (a <link rel="icon"> is not one)
    const href = m[1];
    if (/^mailto:|^\/$/.test(href)) continue;
    assert.match(href, /^https:\/\/app\.testpilot\.ai\.id\/(signup|login)$/, `unexpected link ${href}`);
  }
  assert.doesNotMatch(page, /docs\.google\.com|invite code|Request an invite|Join the beta/i, 'no invite-only wording or invite form left');
  assert.ok((page.match(/https:\/\/app\.testpilot\.ai\.id\/signup/g) || []).length >= 3);
  const header = /<header[^]*?<\/header>/.exec(page)![0];
  assert.match(header, /<a href="https:\/\/app\.testpilot\.ai\.id\/signup"[^>]*>Sign up free<\/a>/, 'the header button goes straight to sign-up');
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

// SCOPE-16: the tutorial video
const MEDIA = 'deploy/landing/media/';

/** Length in seconds from the MP4's movie header (mvhd), so the page is checked against the file that ships. */
function mp4Seconds(file: string): number {
  const buf = readFileSync(file);
  const at = buf.indexOf('mvhd', 0, 'latin1');
  if (at < 0) throw new Error('no mvhd box');
  const v = buf[at + 4];
  const scale = buf.readUInt32BE(at + (v === 1 ? 24 : 16));
  const dur = v === 1 ? Number(buf.readBigUInt64BE(at + 28)) : buf.readUInt32BE(at + 20);
  return dur / scale;
}
const VIDEO_SECONDS = mp4Seconds(MEDIA + 'testpilot-tutorial-720p.mp4');

/** Top-level MP4 boxes in file order, e.g. ['ftyp', 'moov', 'free', 'mdat']. */
function mp4Boxes(file: string): string[] {
  const buf = readFileSync(file);
  const boxes: string[] = [];
  for (let at = 0; at + 8 <= buf.length && boxes.length < 20;) {
    let size = buf.readUInt32BE(at);
    if (size === 1) size = Number(buf.readBigUInt64BE(at + 8));
    boxes.push(buf.toString('latin1', at + 4, at + 8));
    if (size < 8) break;
    at += size;
  }
  return boxes;
}

test('landing page: the tour section, its nav link and chapter buttons', () => {
  assert.match(page, /<a href="#tour"[^>]*>Watch the tour<\/a>/);
  assert.match(page, /<section id="tour"[^>]*>\s*(<div[^>]*>\s*)?<h2[^>]*>Watch the full tour<\/h2>/);
  const buttons = [...page.matchAll(/<button type="button" data-t="(\d+)" aria-label="Play from ([^"]+)"/g)];
  assert.equal(buttons.length, 7, 'one button per chapter');
  let last = -1;
  for (const [, t, label] of buttons) {
    const secs = Number(t);
    assert.ok(secs > last && secs < VIDEO_SECONDS, `chapter at ${secs}s is inside the video and in order`);
    const [m, s] = label.split(', ').pop()!.split(':').map(Number);
    assert.equal(m * 60 + s, secs, `label "${label}" shows the same time`);
    last = secs;
  }
  assert.match(page, /getElementById\('tour-video'\)[^]*currentTime = t[^]*loadedmetadata/, 'buttons seek, and wait for the video index first');
});

test('landing page: the stated length matches the video (SCOPE-21)', () => {
  const words = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen'];
  const total = Math.round(VIDEO_SECONDS), m = Math.floor(total / 60), sec = total % 60;
  assert.match(page, new RegExp(`<p class="intro">${words[Math.round(VIDEO_SECONDS / 60)]} minutes,`), 'intro says the rounded length');
  assert.ok(page.includes(`aria-label="TestPilot tutorial video, ${m} minutes ${sec} seconds,`), `video label says ${m} minutes ${sec} seconds`);
});

test('landing page and app: the tab icon is the SCOPE-17 mark (SCOPE-21)', () => {
  assert.match(page, /<link rel="icon" href="favicon.svg" type="image\/svg\+xml">/);
  for (const f of ['deploy/landing/favicon.svg', 'src/dashboard/static/favicon.svg']) {
    const svg = readFileSync(f, 'utf8');
    assert.ok(svg.includes('#4f51c0'), `${f} uses the accent`);
    assert.ok(!/d4f28a|>TP</i.test(svg), `${f} is not the old lime TP tile`);
  }
});

test('landing page: the video loads nothing until played, plays inline, and points at real files', () => {
  const video = /<video id="tour-video"([^>]*)>([^]*?)<\/video>/.exec(page);
  assert.ok(video, 'one video element');
  const [, attrs, inner] = video!;
  for (const a of [' controls', ' playsinline', ' preload="none"', ' aria-label="']) assert.ok(attrs.includes(a), `video has${a}`);
  const poster = /poster="([^"]+)"/.exec(attrs)![1];
  const sources = [...inner.matchAll(/<source src="([^"]+)" type="video\/mp4">/g)].map(m => m[1]);
  assert.equal(sources.length, 1);
  for (const f of [poster, sources[0]]) {
    assert.match(f, /^media\/[\w.-]+$/, 'served from the landing folder, same origin');
    assert.ok(existsSync('deploy/landing/' + f), `${f} exists`);
  }
});

test('landing page: the video file starts playing while it downloads and stays small', () => {
  const mp4 = MEDIA + 'testpilot-tutorial-720p.mp4';
  const boxes = mp4Boxes(mp4);
  assert.ok(boxes.includes('moov') && boxes.includes('mdat'), boxes.join(','));
  assert.ok(boxes.indexOf('moov') < boxes.indexOf('mdat'), `index first (faststart): ${boxes.join(',')}`);
  assert.ok(statSync(mp4).size < 50 * 1024 * 1024, 'under 50 MB');
  assert.ok(statSync(MEDIA + 'testpilot-tutorial-poster.webp').size < 200 * 1024, 'poster under 200 KB');
});

// SCOPE-17: fonts are served from the landing folder, not Google
test('landing page: fonts are self-hosted and the files exist', () => {
  assert.doesNotMatch(page, /fonts\.googleapis\.com|fonts\.gstatic\.com/, 'no request to Google Fonts');
  const urls = [...page.matchAll(/url\("([^"]+\.woff2)"\)/g)].map(m => m[1]);
  assert.ok(urls.length >= 3, 'the page declares its fonts');
  for (const u of urls) {
    assert.match(u, /^fonts\/[\w.-]+\.woff2$/);
    assert.ok(existsSync('deploy/landing/' + u), `${u} exists`);
  }
});
