/**
 * Phase 5 step 1: browser engines. Chromium is always available. Firefox and WebKit are DISABLED until the browser
 * safety suite has passed on that exact engine build (scripts/verify-engines.ts writes the record). A missing,
 * different or tampered build = refused, never "run with less safety".
 */
import { firefox, webkit, chromium, type BrowserType } from 'playwright-core';
import { readFileSync, existsSync, statSync, lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';

export type Engine = 'chromium' | 'firefox' | 'webkit';
export const ENGINES: readonly Engine[] = ['chromium', 'firefox', 'webkit'];
export class EngineUnavailableError extends Error {}

/** Absolute location of the verification record (round 20: never relative to the working directory). */
export const VERIFY_FILE = () => process.env.TESTPILOT_ENGINES_VERIFIED || '/var/lib/testpilot/engines-verified.json';

/** The record (and its folder) must be absolute, owned by root or this user, and not writable by group/others. */
export function trustedRecordPath(p: string): string | null {
  if (!isAbsolute(p)) return 'must be an absolute path';
  const me = process.getuid?.() ?? 0;
  for (const [what, x] of [['file', p], ['folder', dirname(p)]] as const) {
    let st; try { st = statSync(x); } catch { return what === 'file' ? 'missing' : 'folder missing'; }
    if (st.uid !== 0 && st.uid !== me) return `${what} is owned by another user`;
    if (st.mode & 0o022) return `${what} is writable by group/others`;
  }
  return null;
}

/** Hash of a whole engine install folder: every file's relative path + content (symlinks by target). */
const MAX_FILES = 50_000;
const fullHashCache = new Map<string, { stamp: string; sha256: string }>();
function walk(root: string): string[] {
  const out: string[] = []; const stack = [root];
  while (stack.length) {
    const d = stack.pop()!;
    for (const n of readdirSync(d).sort()) {
      const f = join(d, n); const st = lstatSync(f); out.push(f);
      if (out.length > MAX_FILES) throw new Error('engine folder has too many files');
      if (st.isDirectory()) stack.push(f);
    }
  }
  return out.sort();
}
function folderFingerprint(root: string): string {
  const files = walk(root);
  // cheap stamp (path + type + size + mtime + inode): when nothing changed, the full content hash is reused
  const stamp = createHash('sha256').update(files.map(f => { const st = lstatSync(f); return `${relative(root, f)}|${st.mode}|${st.size}|${st.mtimeMs}|${st.ino}`; }).join('\n')).digest('hex');
  const hit = fullHashCache.get(root); if (hit && hit.stamp === stamp) return hit.sha256;
  const h = createHash('sha256');
  for (const f of files) {
    const st = lstatSync(f); h.update(relative(root, f) + '\0' + (st.isSymbolicLink() ? 'L' : st.isDirectory() ? 'D' : 'F') + '\0');
    if (st.isSymbolicLink()) h.update(readlinkSync(f)); else if (st.isFile()) h.update(readFileSync(f));
    h.update('\0');
  }
  const sha256 = h.digest('hex'); fullHashCache.set(root, { stamp, sha256 }); return sha256;
}
const PW_VERSION = (() => { try { return JSON.parse(readFileSync(new URL('../../node_modules/playwright-core/package.json', import.meta.url), 'utf8')).version; } catch { return 'unknown'; } })();

/** Optional install location (FIREFOX_PATH / WEBKIT_PATH). The SAME path is fingerprinted and launched. */
export function enginePath(e: Engine): string | undefined { return e === 'firefox' ? process.env.FIREFOX_PATH || undefined : e === 'webkit' ? process.env.WEBKIT_PATH || undefined : undefined; }
export function engineType(e: Engine): BrowserType { return e === 'firefox' ? firefox : e === 'webkit' ? webkit : chromium; }

/** Identity of an installed engine build: path + size + sha256 of the executable. */
export function engineFingerprint(e: Exclude<Engine, 'chromium'>): { path: string; sha256: string; playwright: string } | null {
  let path: string;
  try { path = enginePath(e) ?? engineType(e).executablePath(); } catch { return null; }
  if (!path || !existsSync(path) || !statSync(path).isFile()) return null;
  // round 20: the WHOLE install folder (the launcher alone is a thin wrapper; the engine is in libxul.so / WebKit libs)
  return { path, sha256: folderFingerprint(dirname(path)), playwright: PW_VERSION };
}

/** Throws unless the engine may be used. Verification mode (the verify script only) may launch an unverified build. */
export function assertEngineAllowed(e: Engine): void {
  if (!ENGINES.includes(e)) throw new EngineUnavailableError(`Unknown browser engine: ${String(e).slice(0, 20)}`);
  if (e === 'chromium') return;
  const fp = engineFingerprint(e);
  if (!fp) throw new EngineUnavailableError(`${e} is not installed on this server.`);
  if (process.env.TESTPILOT_ENGINE_VERIFYING === e) return;
  const bad = trustedRecordPath(VERIFY_FILE());
  if (bad) throw new EngineUnavailableError(`${e} is disabled: the verification record ${VERIFY_FILE()} is not trusted (${bad}).`);
  let rec: any;
  try { rec = JSON.parse(readFileSync(VERIFY_FILE(), 'utf8'))[e]; } catch { rec = null; }
  if (!rec || rec.sha256 !== fp.sha256 || rec.playwright !== fp.playwright || rec.passed !== true)
    throw new EngineUnavailableError(`${e} is disabled: its safety checks have not passed on this exact build (run scripts/verify-engines.ts).`);
}

/** Which engines this server can run right now (for the API / dashboard). */
export function availableEngines(): Engine[] { return ENGINES.filter(e => { try { assertEngineAllowed(e); return true; } catch { return false; } }); }

/** Per-engine launch + context settings that give the SAME safety as Chromium's flags. */
export function firefoxPrefs(): Record<string, string | number | boolean> {
  return {
    'media.peerconnection.enabled': false,            // WebRTC could send UDP around the proxy
    'network.dns.disablePrefetch': true, 'network.prefetch-next': false, 'network.predictor.enabled': false,
    'network.captive-portal-service.enabled': false, 'network.connectivity-service.enabled': false,
    'app.update.enabled': false, 'browser.safebrowsing.malware.enabled': false, 'browser.safebrowsing.phishing.enabled': false,
    'datareporting.healthreport.uploadEnabled': false, 'toolkit.telemetry.enabled': false, 'extensions.update.enabled': false,
    'network.proxy.allow_hijacking_localhost': true,   // localhost also goes through the proxy (like Chrome's <-loopback>)
    'dom.serviceWorkers.enabled': false,
  };
}
