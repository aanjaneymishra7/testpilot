import { spawn } from 'node:child_process';
import { mkdir, chown, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RunConfig, RunResult } from '../engine/types.js';
import type { OtpSource } from '../otp/inbox.js';

/**
 * Runs each test run in its OWN short-lived container:
 *  - non-root (uid 10001), all Linux capabilities dropped, no-new-privileges, custom seccomp profile
 *  - read-only root filesystem; only /tmp (tmpfs) and this run's own /out are writable
 *  - memory / CPU / process limits and a hard wall-clock timeout
 *  - attached to the "tp-runs" network, whose host firewall (infra/egress-firewall.sh) only allows the public internet
 * A compromised browser or engine bug in one run can't reach our infrastructure, the host, or other customers' runs.
 */
export interface ContainerOptions {
  image: string;            // e.g. testpilot-worker:1.0
  network: string;          // tp-runs
  seccompProfile: string;   // path to infra/seccomp-worker.json
  outRoot: string;          // host folder for run outputs
  timeoutMs: number;        // hard limit per run
  memory: string;           // e.g. "2g"
  cpus: string;             // e.g. "1"
  pids: number;             // e.g. 512
  docker?: string;          // docker binary
  extraEnv?: Record<string, string>;
}

export const defaultContainerOptions = (): ContainerOptions => ({
  image: process.env.TP_WORKER_IMAGE ?? 'testpilot-worker:local',
  network: process.env.TP_RUN_NETWORK ?? 'tp-runs',
  seccompProfile: resolve(process.env.TP_SECCOMP ?? 'infra/seccomp-worker.json'),
  outRoot: resolve(process.env.TP_OUT_ROOT ?? 'output'),
  timeoutMs: Number(process.env.TP_RUN_TIMEOUT_MS ?? 15 * 60_000),
  memory: process.env.TP_RUN_MEMORY ?? '2g',
  cpus: process.env.TP_RUN_CPUS ?? '1',
  pids: Number(process.env.TP_RUN_PIDS ?? 512),
});

export function dockerArgs(id: string, outDir: string, o: ContainerOptions): string[] {
  return [
    'run', '--rm', '-i', '--name', `tp-run-${id}`,
    '--network', o.network,
    '--user', '10001:10001',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--security-opt', `seccomp=${o.seccompProfile}`,
    '--read-only',
    '--tmpfs', '/tmp:size=512m,mode=1777,noexec,nosuid,nodev',
    '--memory', o.memory, '--memory-swap', o.memory,
    '--cpus', o.cpus,
    '--pids-limit', String(o.pids),
    '--ulimit', 'nofile=4096:4096',
    '--ipc', 'private',
    '--dns-opt', 'ndots:0',
    '-v', `${outDir}:/out/${id}:rw`, // the engine writes to <outputDir>/<run id>; only THIS run's folder is mounted
    ...Object.entries(o.extraEnv ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    o.image,
  ];
}

export async function runInContainer(cfg: RunConfig, run: RunResult, o: ContainerOptions = defaultContainerOptions(), extra: { signal?: AbortSignal; email?: OtpSource & { address: string }; ai?: import('../ai/provider.js').AiConfig } = {}): Promise<RunResult> {
  if (!/^[0-9a-f-]{36}$/.test(run.id)) throw new Error('bad run id');
  const outDir = join(o.outRoot, run.id);
  await mkdir(outDir, { recursive: true, mode: 0o700 });
  await chown(outDir, 10001, 10001).catch(() => {}); // container user owns only its own run folder
  run.status = 'running';
  const child = spawn(o.docker ?? 'docker', dockerArgs(run.id, outDir, o), { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  // OTP requests from the container are UNTRUSTED: only this run's own inbox, our own sender filter (never a regex from
  // the container), bounded numbers, at most 2 in flight and 20 per run.
  let partial = '', inFlight = 0, asked = 0;
  const from = cfg.auth?.otpFrom ? new RegExp(cfg.auth.otpFrom.replace(/[.+?^${}()|[\]\\]/g, '\\$&'), 'i') : undefined;
  const reply = (m: object) => { if (child.stdin.writable) child.stdin.write(JSON.stringify(m) + '\n'); };
  const onLine = (l: string) => {
    if (!extra.email || !l.startsWith('TP_OTP_WAIT ')) return;
    let m: any; try { m = JSON.parse(l.slice(12)); } catch { return; }
    if (!Number.isInteger(m?.id) || m.id < 1 || m.id > 1e6) return;
    if (inFlight >= 2 || ++asked > 20) return reply({ id: m.id, error: 'too many OTP requests' });
    const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(v, lo), hi) : undefined;
    inFlight++;
    extra.email.waitForOtp(extra.email.address, { since: num(m.since, 0, Date.now()), timeoutMs: num(m.timeoutMs, 1000, 180_000), length: num(m.length, 4, 10), from })
      .then(code => reply({ id: m.id, code }), e => reply({ id: m.id, error: String(e?.message ?? e).slice(0, 200) }))
      .finally(() => inFlight--);
  };
  child.stdout.on('data', d => {
    stdout += d; if (stdout.length > 32 * 1024 * 1024) stdout = stdout.slice(-16 * 1024 * 1024);
    if (!extra.email) return;
    partial += d; const parts = partial.split('\n'); partial = parts.pop()!.slice(-64 * 1024);
    parts.forEach(onLine);
  });
  child.stdin.on('error', () => {});
  child.stderr.on('data', d => { stderr = (stderr + d).slice(-8192); });
  const first = JSON.stringify({ id: run.id, config: { ...cfg, outputDir: undefined, knowledgeDir: undefined }, inboxAddress: extra.email?.address, ...(extra.ai ? { ai: extra.ai } : {}) }) + '\n';   // AI key: stdin only, never argv/env/disk
  if (extra.email) child.stdin.write(first); else child.stdin.end(first); // stdin stays open only for OTP replies
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; spawn(o.docker ?? 'docker', ['kill', `tp-run-${run.id}`]); }, o.timeoutMs);
  const kill = () => { spawn(o.docker ?? 'docker', ['kill', `tp-run-${run.id}`], { stdio: 'ignore' }).on('error', () => {}); };
  if (extra.signal?.aborted) kill(); else extra.signal?.addEventListener('abort', kill, { once: true }); // cancelled -> the container is killed
  const code: number = await new Promise(r => child.on('close', c => r(c ?? -1)));
  if (!child.stdin.destroyed) child.stdin.end();
  clearTimeout(timer);
  const line = stdout.split('\n').reverse().find(l => l.startsWith('TP_RESULT '));
  if (line) {
    const res = JSON.parse(line.slice('TP_RESULT '.length)) as RunResult;
    Object.assign(run, res, { id: run.id, artifacts: res.artifacts.map(a => a.replace(`/out/${run.id}`, outDir)) });
  } else {
    run.status = 'error';
    run.error = timedOut ? `Run exceeded the ${Math.round(o.timeoutMs / 1000)} s limit and was stopped`
      : code === 137 ? 'Run was killed (memory limit reached)' : `Worker exited with code ${code}`;
    run.finishedAt = new Date().toISOString();
  }
  return run;
}

/** Fails fast at server start if the isolation pieces are missing. */
export async function checkContainerSetup(o: ContainerOptions = defaultContainerOptions()): Promise<string | null> {
  const run = (args: string[]) => new Promise<number>(r => spawn(o.docker ?? 'docker', args, { stdio: 'ignore' }).on('close', c => r(c ?? 1)).on('error', () => r(1)));
  if (await run(['image', 'inspect', o.image])) return `worker image ${o.image} not found (build infra/Dockerfile)`;
  if (await run(['network', 'inspect', o.network])) return `network ${o.network} not found (run infra/egress-firewall.sh)`;
  return null;
}

export async function cleanupRunOutput(o: ContainerOptions, id: string) { await rm(join(o.outRoot, id), { recursive: true, force: true }); }
