/** Phase 5 step 3: engine-only problems are reported; shared ones, pages not opened by both, skipped engines and info notes are not. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { crossEngineFindings } from '../src/engine/cross-engine.js';
import type { Finding } from '../src/engine/types.js';

const U = (p: string) => 'https://shop.test' + p;
const f = (type: Finding['type'], p: string, message: string, severity: Finding['severity'] = 'major'): Finding => ({ type, severity, url: U(p), message });

test('cross-engine: engine-only and chromium-only problems found; shared ones not', () => {
  const main = { pagesVisited: [U('/'), U('/cart'), U('/about')], findings: [
    f('console-error', '/', 'TypeError: x is undefined'),                     // shared
    f('mobile', '/', '[pixel-8-portrait] 3 tap target(s) smaller than 44×44px.', 'minor'),   // shared (engine tag differs)
    f('http-error', '/cart', 'GET /api/cart → 500'),                           // chromium only
    f('form-validation', '/cart', 'XSS'),                                      // not comparable (chromium-only check)
    f('console-error', '/about', 'chromium-only but /about not opened on webkit'),
    f('http-error', '/', 'note', 'info'),
  ] };
  const er = { webkit: { pagesVisited: [U('/'), U('/cart'), U('/webkit-extra')], findings: [
    f('console-error', '/webkit-extra', 'only webkit opened this page: not comparable'),
    f('console-error', '/', 'TypeError: x is undefined'),
    f('mobile', '/', '[webkit:pixel-8-portrait] 3 tap target(s) smaller than 44×44px.', 'minor'),
    f('console-error', '/cart', 'ReferenceError: structuredClone is not defined'),   // webkit only
    f('mobile', '/cart', '[webkit:iphone-14-portrait] Page scrolls sideways by 40px: content is wider than the screen.', 'minor'),   // webkit only
  ] }, firefox: { pagesVisited: [U('/')], findings: [], error: 'disabled' } };
  const out = crossEngineFindings(main, er).map(x => x.message);
  assert.deepEqual(out.sort(), [
    '[chromium only] GET /api/cart → 500',
    '[webkit only] ReferenceError: structuredClone is not defined',
    '[webkit only] [webkit:iphone-14-portrait] Page scrolls sideways by 40px: content is wider than the screen.',
    '[webkit] 1 page(s) Chromium reached were not reached on webkit.',
  ].sort());
  const x = crossEngineFindings(main, er).find(y => /structuredClone/.test(y.message))!;
  assert.deepEqual([x.severity, x.type, (x.evidence as any).engine], ['major', 'console-error', 'webkit']);
});

test('cross-engine: Firefox (no device checks) does not make Chromium mobile findings "chromium only"; output capped', () => {
  const main = { pagesVisited: [U('/')], findings: [f('mobile', '/', '[pixel-8-portrait] No <meta name="viewport"> tag.', 'major')] };
  assert.deepEqual(crossEngineFindings(main, { firefox: { pagesVisited: [U('/')], findings: [] } }), []);
  const many = Array.from({ length: 200 }, (_, i) => f('console-error', '/', 'e' + i));
  assert.ok(crossEngineFindings({ pagesVisited: [U('/')], findings: [] }, { webkit: { pagesVisited: [U('/')], findings: many } }).length <= 51);
  assert.deepEqual(crossEngineFindings(main, undefined), []);
});

test('cross-engine (Phase 7): a11y compared too — engine tags ignored for matching; Firefox never flags device a11y as "chromium only"', () => {
  const a = (p: string, m: string) => f('a11y', p, m);
  const main = { pagesVisited: [U('/')], findings: [a('/', '[image-alt] Images must have alternative text (1 element)'), a('/', '[pixel-8-portrait] [target-size] Touch targets must be large enough (3 elements)')] };
  const webkit = { pagesVisited: [U('/')], findings: [a('/', '[webkit] [image-alt] Images must have alternative text (1 element)'), a('/', '[webkit:pixel-8-portrait] [target-size] Touch targets must be large enough (3 elements)'), a('/', '[webkit] [focus-visible] 2 element(s) show no visible change when focused')] };
  assert.deepEqual(crossEngineFindings(main, { webkit }).map(x => x.message), ['[webkit only] [webkit] [focus-visible] 2 element(s) show no visible change when focused']);
  assert.deepEqual(crossEngineFindings(main, { firefox: { pagesVisited: [U('/')], findings: [a('/', '[firefox] [image-alt] Images must have alternative text (1 element)')] } }), []);
});
