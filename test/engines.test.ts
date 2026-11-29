/** Phase 5 step 1: Firefox/WebKit are refused unless the safety suite passed on that exact build. */
import { test } from 'node:test'; import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, appendFileSync, chmodSync } from 'node:fs'; import { join } from 'node:path'; import { tmpdir } from 'node:os';
process.umask(0o022);   // records written below must not be group-writable (the gate checks)
import { assertEngineAllowed, availableEngines, engineFingerprint, EngineUnavailableError } from '../src/engine/engines.js';
import { launchBrowser } from '../src/engine/browser.js';

test('engines: chromium always allowed; others gated on a matching verification record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eng-')); const rec = mkdtempSync(join(tmpdir(), 'rec-'));   // record kept OUTSIDE the install folder
  const exe = join(dir, 'firefox'); writeFileSync(exe, 'fake build 1'); writeFileSync(join(dir, 'libxul.so'), 'engine code v1');
  const env = { ...process.env };
  try {
    process.env.TESTPILOT_ENGINES_VERIFIED = join(rec, 'verified.json'); delete process.env.TESTPILOT_ENGINE_VERIFYING;
    assert.doesNotThrow(() => assertEngineAllowed('chromium'));
    assert.throws(() => assertEngineAllowed('safari' as any), /Unknown/);
    process.env.WEBKIT_PATH = join(dir, 'missing');
    assert.throws(() => assertEngineAllowed('webkit'), /not installed/);
    process.env.FIREFOX_PATH = exe;
    assert.throws(() => assertEngineAllowed('firefox'), /disabled/, 'no record');
    const fp = engineFingerprint('firefox')!;
    writeFileSync(process.env.TESTPILOT_ENGINES_VERIFIED, JSON.stringify({ firefox: { ...fp, passed: false } }));
    assert.throws(() => assertEngineAllowed('firefox'), /disabled/, 'record says failed');
    writeFileSync(process.env.TESTPILOT_ENGINES_VERIFIED, JSON.stringify({ firefox: { ...fp, playwright: '0.0.1', passed: true } }));
    assert.throws(() => assertEngineAllowed('firefox'), /disabled/, 'other Playwright version');
    writeFileSync(process.env.TESTPILOT_ENGINES_VERIFIED, JSON.stringify({ firefox: { ...fp, passed: true } }));
    assert.doesNotThrow(() => assertEngineAllowed('firefox'));
    assert.deepEqual(availableEngines(), ['chromium', 'firefox']);
    appendFileSync(join(dir, 'libxul.so'), ' tampered');
    assert.throws(() => assertEngineAllowed('firefox'), /disabled/, 'round 20: a library next to the launcher changed after verification');
    writeFileSync(join(dir, 'libxul.so'), 'engine code v1');
    writeFileSync(process.env.TESTPILOT_ENGINES_VERIFIED, JSON.stringify({ firefox: { ...engineFingerprint('firefox')!, passed: true } }));
    assert.doesNotThrow(() => assertEngineAllowed('firefox'));
    appendFileSync(exe, ' tampered');
    assert.throws(() => assertEngineAllowed('firefox'), /disabled/, 'launcher changed after verification');
    writeFileSync(exe, 'fake build 1');
    // round 20: the record must be absolute and not writable by others
    const good = process.env.TESTPILOT_ENGINES_VERIFIED;
    writeFileSync(good, JSON.stringify({ firefox: { ...engineFingerprint('firefox')!, passed: true } }));
    assert.doesNotThrow(() => assertEngineAllowed('firefox'));
    process.env.TESTPILOT_ENGINES_VERIFIED = 'verified.json';
    assert.throws(() => assertEngineAllowed('firefox'), /not trusted \(must be an absolute path\)/);
    process.env.TESTPILOT_ENGINES_VERIFIED = good;
    chmodSync(good, 0o666); assert.throws(() => assertEngineAllowed('firefox'), /file is writable by group\/others/); chmodSync(good, 0o644);
    chmodSync(rec, 0o777); assert.throws(() => assertEngineAllowed('firefox'), /folder is writable by group\/others/); chmodSync(rec, 0o700);
    assert.doesNotThrow(() => assertEngineAllowed('firefox'));
    appendFileSync(exe, ' tampered');   // unverified build again
    process.env.TESTPILOT_ENGINE_VERIFYING = 'webkit';
    assert.throws(() => assertEngineAllowed('firefox'), /disabled/, 'verifying one engine does not unlock another');
    process.env.TESTPILOT_ENGINE_VERIFYING = 'firefox';
    assert.doesNotThrow(() => assertEngineAllowed('firefox'));
    delete process.env.TESTPILOT_ENGINE_VERIFYING;
    await assert.rejects(launchBrowser({ engine: 'firefox' }), EngineUnavailableError, 'the launcher enforces it');
    await assert.rejects(launchBrowser({ engine: 'webkit' }), EngineUnavailableError);
  } finally { for (const k of ['TESTPILOT_ENGINES_VERIFIED', 'FIREFOX_PATH', 'WEBKIT_PATH', 'TESTPILOT_ENGINE_VERIFYING']) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; } }
});
