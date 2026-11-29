/**
 * Image comparison on a separate thread (round 16): a big, noisy screenshot pair (seconds of CPU, hundreds of MB) must never
 * block the web/worker event loop. At most 2 comparisons at once per process; each has a time limit and a memory cap.
 */
import { Worker } from 'node:worker_threads';
import type { DiffResult } from './diff.js';

const CODE = `
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.mod).then(m => {
  try { const r = m.diffPng(Buffer.from(workerData.a), Buffer.from(workerData.b)); parentPort.postMessage({ ok: true, r }); }
  catch (e) { parentPort.postMessage({ ok: false, message: String(e && e.message || e) }); }
}, e => parentPort.postMessage({ ok: false, message: String(e && e.message || e) }));`;

const MAX = 2; let running = 0; const waiting: Array<() => void> = [];

export async function diffPngOffThread(a: Buffer, b: Buffer, timeoutMs = 20_000): Promise<DiffResult & { workMs?: number }> {
  if (running >= MAX) await new Promise<void>(r => waiting.push(r));
  running++;
  const t0 = Date.now();
  try {
    return await new Promise<DiffResult & { workMs?: number }>((resolve, reject) => {
      const w = new Worker(CODE, { eval: true, workerData: { a, b, mod: new URL('./diff.ts', import.meta.url).href }, resourceLimits: { maxOldGenerationSizeMb: 256 } });
      const timer = setTimeout(() => { void w.terminate(); reject(new Error('comparison took too long')); }, timeoutMs);
      w.once('message', (m: any) => { clearTimeout(timer); void w.terminate(); m.ok ? resolve({ ...m.r, workMs: Date.now() - t0, diffPng: m.r.diffPng ? Buffer.from(m.r.diffPng) : undefined }) : reject(new Error(m.message)); });
      w.once('error', e => { clearTimeout(timer); reject(e); });
      w.once('exit', code => { clearTimeout(timer); reject(new Error(`comparison stopped (${code})`)); });
    });
  } finally { running--; waiting.shift()?.(); }
}
