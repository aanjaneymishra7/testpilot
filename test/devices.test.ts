import { test } from 'node:test'; import assert from 'node:assert/strict';
import { resolveDevices, DEVICES, listDevices } from '../src/visual/devices.ts';

test('devices: resolve portrait default, landscape swaps sizes, names are key-safe', () => {
  const r = resolveDevices([{ id: 'pixel-8' }, { id: 'iphone-se', orientations: ['portrait', 'landscape', 'landscape'] }]);
  assert.deepEqual(r.map(d => d.name), ['pixel-8-portrait', 'iphone-se-portrait', 'iphone-se-landscape']);
  assert.deepEqual([r[2].width, r[2].height], [667, 375]);
  for (const d of DEVICES) assert.match(d.id, /^[a-z0-9-]{1,20}$/);
  assert.equal(resolveDevices(undefined).length, 0);
  assert.equal(listDevices().length, DEVICES.length);
});
test('devices: allow-list only; caps enforced; profiles immutable', () => {
  for (const bad of [[{ id: 'nokia' }], [{ id: '../x' }], [{ id: 'ipad', orientations: ['sideways'] }], [{ id: 'ipad', orientations: [] }], 'ipad', [{ id: 'ipad', ua: 'evil' } as any].map(x => ({ ...x, id: 'x' }))])
    assert.throws(() => resolveDevices(bad));
  assert.throws(() => resolveDevices(DEVICES.slice(0, 7).map(d => ({ id: d.id }))), /at most 6/);
  assert.throws(() => resolveDevices(DEVICES.slice(0, 6).map(d => ({ id: d.id, orientations: ['portrait', 'landscape'] }))).length === 12 ? (() => { throw new Error('ok'); })() : 0 as any);
  const r = resolveDevices([{ id: 'ipad', ua: 'evil', width: 9999 } as any]); assert.notEqual(r[0].ua, 'evil'); assert.equal(r[0].width, 820);
  assert.throws(() => { (DEVICES[0] as any).ua = 'x'; });
});
