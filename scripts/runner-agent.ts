/**
 * Phase 14: TestPilot self-hosted runner. Runs inside YOUR network so TestPilot can test private sites and APIs.
 *   TESTPILOT_URL=https://testpilot.example.com TESTPILOT_RUNNER_TOKEN=tp_runner_… npm run runner
 * It asks TestPilot for runs marked "self-hosted", runs them here with a local Chrome, and sends back the results
 * (findings and visited pages). Screenshots and reports stay in RUNNER_OUT (default ./runner-output).
 * BUILT WITHOUT TESTS (on request).
 */
import { executeRun, newRun } from '../src/engine/run.js';

const base = (process.env.TESTPILOT_URL ?? '').replace(/\/$/, ''); const token = process.env.TESTPILOT_RUNNER_TOKEN ?? '';
if (!/^https?:\/\//.test(base) || !/^tp_runner_[A-Za-z0-9_-]{32}$/.test(token)) { console.error('Set TESTPILOT_URL and TESTPILOT_RUNNER_TOKEN.'); process.exit(2); }
if (base.startsWith('http:') && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(base)) { console.error('TESTPILOT_URL must use https.'); process.exit(2); }
const out = process.env.RUNNER_OUT ?? './runner-output';
const call = async (path: string, body?: unknown) => fetch(base + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(30_000) });
let stopping = false; process.once('SIGTERM', () => { stopping = true; }); process.once('SIGINT', () => { stopping = true; });

while (!stopping) {
  let job: any;
  try { const r = await call('/runner/v1/claim'); if (r.status === 204) { await new Promise(res => setTimeout(res, 5000)); continue; }
    if (!r.ok) { console.error('claim failed: HTTP', r.status); await new Promise(res => setTimeout(res, 15_000)); continue; } job = await r.json(); }
  catch (e: any) { console.error('TestPilot unreachable:', e?.message ?? e); await new Promise(res => setTimeout(res, 15_000)); continue; }
  console.log(`run ${job.id}: ${job.config.url}`);
  const ac = new AbortController();
  const beat = setInterval(async () => { try { const r = await call(`/runner/v1/runs/${job.id}/heartbeat`, { attempts: job.attempts }); if (r.status === 409 || (r.ok && (await r.json()).cancel)) ac.abort(); } catch {} }, 20_000);
  let result: any; let error: string | undefined;
  try {
    const { sessionCookies, ...authSecrets } = job.secrets ?? {};
    const cfg = { ...job.config, auth: job.config.auth ? { ...job.config.auth, ...authSecrets } : undefined, ...(sessionCookies ? { sessionCookies } : {}), allowPrivate: true, outputDir: out, headless: true };
    // the engine has no abort hook: on cancel, report it and exit so the browser dies with this process (run the agent under a restart policy)
    const cancelled = new Promise<never>((_, rej) => ac.signal.addEventListener('abort', () => rej(new Error('cancelled')), { once: true }));
    result = await Promise.race([executeRun(cfg, newRun(), {}), cancelled]);
  } catch (e: any) { error = String(e?.message ?? e); } finally { clearInterval(beat); }
  const body = result ? { attempts: job.attempts, status: result.status, findings: result.findings.map((f: any) => ({ type: f.type, severity: f.severity, url: f.url, message: f.message })), pagesVisited: result.pagesVisited, requestCount: result.requests?.length ?? 0, error: result.error }
    : { attempts: job.attempts, status: 'error', error: error ?? (ac.signal.aborted ? 'cancelled' : 'failed') };
  try { const r = await call(`/runner/v1/runs/${job.id}/finish`, body); console.log(`run ${job.id}: ${body.status} (sent: HTTP ${r.status}); files in ${out}/${result?.id ?? ''}`); if (ac.signal.aborted && !result) process.exit(0); } catch (e: any) { console.error('could not send the result:', e?.message ?? e); }
}
