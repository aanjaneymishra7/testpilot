/** SCOPE-23: what the code imports is what package.json lists, and admin one-time passwords are uniform. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { builtinModules } from 'node:module';
import { oneTimePassword } from '../src/admin/auth.js';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const files = (dir: string): string[] => readdirSync(dir).flatMap(n => { const p = join(dir, n); return statSync(p).isDirectory() ? files(p) : /\.(ts|mjs)$/.test(n) ? [p] : []; });
// imports, plus files loaded by path (require.resolve('axe-core/axe.min.js'))
const importsIn = (f: string) => [...readFileSync(f, 'utf8').matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"\n]*?from\s+'([^'.][^']*)'|(?:^|\n)\s*import\s+'([^'.][^']*)'|import\(\s*'([^'.][^']*)'\s*\)|require\.resolve\(\s*'([^'.][^']*)'/g)]
  .map(m => m[1] ?? m[2] ?? m[3] ?? m[4]).filter(Boolean).map(s => s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]);
const builtin = (n: string) => n.startsWith('node:') || builtinModules.includes(n);

test('every package the app and scripts import is listed in dependencies (SCOPE-23)', () => {
  const used = new Set(['src', 'scripts'].flatMap(files).flatMap(importsIn).filter(n => !builtin(n)));
  const missing = [...used].filter(n => !(n in (pkg.dependencies ?? {}))).sort();
  assert.deepEqual(missing, [], 'imported but not in dependencies (it only works while another package happens to install it)');
});

test('every runtime dependency is used (SCOPE-23)', () => {
  const tooling = new Set(['typescript', 'tsx', '@types/node']);   // run or type-check the code, not imported by it
  const used = new Set(['src', 'scripts', 'test'].flatMap(files).flatMap(importsIn));
  const unused = Object.keys(pkg.dependencies ?? {}).filter(n => !tooling.has(n) && !used.has(n)).sort();
  assert.deepEqual(unused, [], 'listed in dependencies but never imported');
});

test('admin one-time passwords use every character equally often (SCOPE-23)', () => {
  const counts = new Map<string, number>();
  for (let i = 0; i < 20000; i++) for (const ch of oneTimePassword().replace(/-/g, '')) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  assert.equal(counts.size, 55, 'all 55 characters appear');
  const v = [...counts.values()];
  // 400,000 characters, ~7,270 each; random noise is about ±3%. `byte % 55` made 36 of them 25% more common.
  assert.ok(Math.max(...v) / Math.min(...v) < 1.15, `max/min frequency ${(Math.max(...v) / Math.min(...v)).toFixed(3)}`);
  assert.match(oneTimePassword(), /^([a-km-np-zA-HJ-NP-Z2-9]{5}-){3}[a-km-np-zA-HJ-NP-Z2-9]{5}$/, 'still 4 groups of 5 from the unambiguous set');
});
