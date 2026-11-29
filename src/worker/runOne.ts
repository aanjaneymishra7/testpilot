/**
 * Container entry point: runs exactly ONE test run, then exits.
 * Input: the run config as JSON on stdin. Output: artifacts in /out, and the (already redacted) result as the
 * last stdout line, prefixed with TP_RESULT. Nothing from the API server (keys, other runs) exists in here.
 */
import { executeRun, newRun } from '../engine/run.js';
import { AiClient, type AiConfig } from '../ai/provider.js';
import { executeApiRun } from '../api-testing/job.js';
import type { RunConfig } from '../engine/types.js';

// Last-resort safety net: one bad request must never take down every run in this process.
process.on('unhandledRejection', e => console.error('[testpilot] unhandled rejection (contained):', (e as any)?.message ?? e));
process.on('uncaughtException', e => console.error('[testpilot] uncaught exception (contained):', e?.message ?? e));


// stdin protocol: line 1 = {"id", "config", "inboxAddress"?}; later lines = replies to OTP requests (see runner/docker.ts).
import { createInterface } from 'node:readline';
import type { OtpSource } from '../otp/inbox.js';
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = rl[Symbol.asyncIterator]();
let total = 0;
const first = await lines.next();
// 8 MB: API runs carry their spec (itself capped at 5 MB when parsed)
if (first.done || first.value.length > 8 * 1024 * 1024) { console.error('config missing or too large'); process.exit(2); }
const { id, config, inboxAddress, ai } = JSON.parse(first.value) as { id: string; config: RunConfig; inboxAddress?: string; ai?: AiConfig };
// Replies from the host, matched by request id.
const waiting = new Map<number, { ok: (c: string) => void; fail: (e: Error) => void }>();
void (async () => {
  for (;;) {
    const n = await lines.next(); if (n.done) break;
    if ((total += n.value.length) > 1024 * 1024) break;
    try { const m = JSON.parse(n.value); const w = waiting.get(m.id); if (!w) continue; waiting.delete(m.id); typeof m.code === 'string' ? w.ok(m.code) : w.fail(new Error(String(m.error ?? 'no OTP'))); } catch {}
  }
  for (const w of waiting.values()) w.fail(new Error('host closed the OTP channel'));
})();
let seq = 0;
/** Email OTP through the host: this container has no database access and only ever learns its own run's codes. */
const hostInbox: OtpSource | undefined = inboxAddress ? {
  newAddress: () => inboxAddress,
  waitForOtp: (_to, opts = {}) => new Promise<string>((ok, fail) => {
    const rid = ++seq; waiting.set(rid, { ok, fail });
    process.stdout.write('\nTP_OTP_WAIT ' + JSON.stringify({ id: rid, since: opts.since, timeoutMs: opts.timeoutMs, length: opts.length }) + '\n');
  }),
} : undefined;
const run = newRun();
if (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) run.id = id;
// The container decides these, not the caller: output location, and no "private targets" unless the operator allowed it.
// TP_WORKER_OUT: only for testing this entry point outside Docker (the image never sets it).
const cfg: RunConfig = { ...config, outputDir: process.env.TP_WORKER_OUT ?? '/out', headless: true, knowledgeDir: '/nonexistent' };
const result = (config as any).kind === 'api'
  ? await executeApiRun({ ...(config as any), guard: undefined }, run, cfg.outputDir!)
  : await executeRun(cfg, run, { email: hostInbox, ai: ai ? new AiClient(ai) : undefined });
process.stdout.write('\nTP_RESULT ' + JSON.stringify(result) + '\n');
process.exit(0);
