/**
 * Enables Firefox / WebKit on this server: runs the browser safety suite on that engine and, ONLY if every test passes,
 * records the exact build (sha256 of the executable + Playwright version). Any failure removes the record.
 *   node --import tsx scripts/verify-engines.ts firefox webkit      (run as the non-root browser user)
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { engineFingerprint, VERIFY_FILE, type Engine } from '../src/engine/engines.js';

export const SAFETY_SUITE = ['safety', 'ssrf-browser', 'egress-proxy', 'step2-proxy', 'isolation', 'origin', 'redact', 'forms', 'misc', 'auth', 'otp-security',
  'review-findings', 'review2-findings', 'review3-findings', 'review4-findings', 'review5-findings', 'review6-findings',
  'visual', 'devices-capture', 'mobile-checks', 'touch-crawl', 'review19-findings'].map(n => `test/${n}.test.ts`);

function save(update: (r: Record<string, unknown>) => void) {
  let r: Record<string, unknown> = {}; try { r = JSON.parse(readFileSync(VERIFY_FILE(), 'utf8')); } catch {}
  mkdirSync(dirname(VERIFY_FILE()), { recursive: true, mode: 0o755 });
  update(r); const tmp = VERIFY_FILE() + '.tmp'; writeFileSync(tmp, JSON.stringify(r, null, 2), { mode: 0o644 }); renameSync(tmp, VERIFY_FILE());
}

const engines = process.argv.slice(2).filter((e): e is Exclude<Engine, 'chromium'> => e === 'firefox' || e === 'webkit');
if (!engines.length) { console.error('usage: verify-engines.ts firefox|webkit ...'); process.exit(2); }
let bad = 0;
for (const e of engines) {
  const fp = engineFingerprint(e);
  if (!fp) { console.log(`${e}: not installed — stays disabled`); save(r => { delete r[e]; }); bad++; continue; }
  console.log(`${e}: running ${SAFETY_SUITE.length} safety test files on ${fp.path}`);
  const res = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', '--test-timeout=300000', ...SAFETY_SUITE],
    { stdio: 'inherit', env: { ...process.env, TESTPILOT_ENGINE_VERIFYING: e } });
  const after = engineFingerprint(e);   // the build must not change while it's being tested
  if (res.status === 0 && after && after.sha256 === fp.sha256) { save(r => { r[e] = { ...fp, passed: true, verifiedAt: new Date().toISOString(), suite: SAFETY_SUITE }; }); console.log(`${e}: ENABLED`); }
  else { save(r => { delete r[e]; }); console.log(`${e}: safety suite failed — stays disabled`); bad++; }
}
process.exit(bad ? 1 : 0);
