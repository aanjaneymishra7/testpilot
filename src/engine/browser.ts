import { chromium, type Browser, type LaunchOptions } from 'playwright-core';
import { assertEngineAllowed, engineType, enginePath, firefoxPrefs, type Engine } from './engines.js';

/** Context options per engine. Firefox/WebKit can't pin the egress proxy's per-run key like Chrome's SPKI flag, so they
 *  accept the proxy's certificate; the proxy itself verifies every upstream certificate. Safe ONLY because all traffic
 *  goes through the proxy, which is what the engine safety suite proves before an engine is enabled. */
export function contextSafety(engine: Engine) { return engine === 'chromium' ? {} : { ignoreHTTPSErrors: true }; }

export const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';

export class UnsafeBrowserError extends Error {}

/**
 * Chrome flags callers may pass. ALLOWLIST, not blocklist: anything else (--no-sandbox=1,
 * --disable-seccomp-filter-sandbox, --single-process, ...) is rejected outright.
 */
const ALLOWED_ARG_PREFIXES = ['--host-resolver-rules=', '--window-size=', '--lang=', '--force-webrtc-ip-handling-policy=',
  '--ignore-certificate-errors-spki-list=']; // only ever set by the egress proxy: trust THIS run's interception key

/** Stop Chrome's own background traffic (updates, sign-in, safe-browsing, translate, metrics) from leaving our workers. */
const QUIET = ['--disable-background-networking', '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
  '--disable-default-apps', '--disable-domain-reliability', '--disable-client-side-phishing-detection', '--metrics-recording-only', '--no-pings',
  '--disable-features=OptimizationHints,MediaRouter,Translate,AutofillServerCommunication,CertificateTransparencyComponentUpdater,InterestFeedContentSuggestions,SafeBrowsingEnhancedProtection'];

export interface ProxySettings { server: string; username: string; password: string; bypass?: string; }

/**
 * The only place Chrome is launched. The sandbox is ALWAYS on. As root Chrome cannot sandbox itself,
 * so we refuse unless TESTPILOT_ALLOW_ROOT_BROWSER=1 is set.
 */
export async function launchBrowser(opts: { headless?: boolean; args?: string[]; proxy?: ProxySettings; engine?: Engine } = {}): Promise<{ browser: Browser; sandboxed: boolean; engine: Engine }> {
  const engine = opts.engine ?? (process.env.TESTPILOT_ENGINE_VERIFYING as Engine | undefined) ?? 'chromium';
  assertEngineAllowed(engine);
  for (const a of opts.args ?? []) {
    if (!ALLOWED_ARG_PREFIXES.some(p => a.startsWith(p))) throw new UnsafeBrowserError(`Chrome flag not allowed: ${a}`);
  }
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (isRoot) {
    if (process.env.TESTPILOT_ALLOW_ROOT_BROWSER !== '1') {
      throw new UnsafeBrowserError('Refusing to run Chrome as root: the browser sandbox would be disabled. Run as a normal user (e.g. `USER node` in Docker), or set TESTPILOT_ALLOW_ROOT_BROWSER=1 to accept the risk.');
    }
    console.warn('WARNING: running Chrome as root WITHOUT its sandbox (TESTPILOT_ALLOW_ROOT_BROWSER=1). Do not do this for untrusted sites.');
  }
  if (engine !== 'chromium') {
    // Chrome-only flags (proxy key pinning, UDP policy) are replaced by per-engine prefs + context options (contextSafety).
    const b = await engineType(engine).launch({ executablePath: enginePath(engine), headless: opts.headless ?? true, ...(opts.proxy ? { proxy: opts.proxy } : {}),
      ...(engine === 'firefox' ? { firefoxUserPrefs: firefoxPrefs() } : {}) });
    return { browser: b, sandboxed: !isRoot, engine };
  }
  const launch: LaunchOptions = {
    executablePath: CHROME, headless: opts.headless ?? true, chromiumSandbox: !isRoot,
    args: [...(isRoot ? ['--no-sandbox'] : []), ...QUIET, ...(opts.args ?? [])],
    ...(opts.proxy ? { proxy: opts.proxy } : {}),
  };
  return { browser: await chromium.launch(launch), sandboxed: !isRoot, engine };
}
