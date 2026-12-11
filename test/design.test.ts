// SCOPE-17: guard the calmer design system in the dashboard stylesheet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const css = readFileSync('src/dashboard/static/app.css', 'utf8');

test('dashboard styles: no hard offset "sticker" shadows', () => {
  const hits = css.match(/box-shadow:\s*-?\d+px\s+-?\d+px\s+0\s/g) || [];
  assert.deepEqual(hits, [], 'use the --elev-* tokens instead');
});

test('dashboard styles: labels are sentence case, not all caps', () => {
  assert.doesNotMatch(css, /text-transform:\s*uppercase/);
});

test('dashboard styles: Inter for text, Plex Mono for data, and every font file is served', () => {
  assert.doesNotMatch(css, /Bricolage|font-display\.woff2|font-sans-\d/);
  assert.match(css, /--font-text: "Inter"/); assert.match(css, /--font-mono: "Plex Mono"/);
  const routes = readFileSync('src/dashboard/routes.ts', 'utf8');
  for (const [, f] of css.matchAll(/url\("\/static\/([\w.-]+\.woff2)"\)/g)) {
    assert.ok(existsSync('src/dashboard/static/' + f), f + ' exists');
    assert.ok(routes.includes(`'${f}'`), f + ' is in the static file list');
  }
});

test('dashboard styles: layout sizes from the brief (250px sidebar, 64px top bar)', () => {
  assert.match(css, /--side-w: 250px/); assert.match(css, /--top-h: 64px/);
  assert.match(css, /\.top \{[^}]*height: var\(--top-h\)/);
});

test('dashboard styles: every CSS variable used is defined', () => {
  const defined = new Set([...css.matchAll(/--([a-z0-9-]+)\s*:/g)].map(m => m[1]));
  const runtime = new Set(['i', 'w', 'bg', 'bd', 'c', 't', 'l', 'h', 'n']);   // set inline by app.js or per component
  for (const [, name] of css.matchAll(/var\(--([a-z0-9-]+)/g)) {
    assert.ok(defined.has(name) || runtime.has(name), `--${name} is used but never defined`);
  }
  for (const theme of ['light', 'dark']) {
    const block = css.match(new RegExp(`\\[data-theme="${theme}"\\] \\{([^}]*)\\}`))![1];
    for (const t of ['--accent', '--accent-text', '--ok-tint', '--bad-text', '--elev-1', '--inverse-bg', '--chart-ok', '--scrim']) assert.ok(block.includes(t + ':'), `${theme} theme sets ${t}`);
  }
});
