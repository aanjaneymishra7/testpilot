/**
 * Parses an uploaded spec on a separate thread with a time limit, so even a pathological spec can never freeze the web
 * server's event loop (round 13). Each call uses a short-lived worker that is terminated when done or on timeout.
 */
import { Worker } from 'node:worker_threads';
import { SpecError, type ApiModel } from './spec.js';

const CODE = `
const { parentPort, workerData } = require('node:worker_threads');
import(workerData.mod).then(m => {
  try { parentPort.postMessage({ ok: true, model: m.importSpec(workerData.text) }); }
  catch (e) { parentPort.postMessage({ ok: false, spec: e instanceof m.SpecError, message: String(e && e.message || e) }); }
}, e => parentPort.postMessage({ ok: false, spec: false, message: String(e && e.message || e) }));`;

// Round 14: at most MAX_THREADS parses at once (each capped in memory) and a short queue; beyond that callers get
// SpecBusyError at once (HTTP 503), so concurrent uploads can never exhaust the web process's memory.
const MAX_THREADS = 2, MAX_QUEUE = 8;
export class SpecBusyError extends Error { constructor() { super('Too many specs are being read right now. Try again in a moment.'); } }
let running = 0; const waiting: Array<() => void> = [];
const perOwner = new Map<string, number>();   // round 15: one org can hold at most one slot (running or queued)

export async function importSpecOffThread(text: string, timeoutMs = 10_000, owner?: string): Promise<ApiModel> {
  if (owner) { if ((perOwner.get(owner) ?? 0) >= 1) throw new SpecBusyError(); perOwner.set(owner, 1); }
  try { return await slot(text, timeoutMs); } finally { if (owner) perOwner.delete(owner); }
}

async function slot(text: string, timeoutMs: number): Promise<ApiModel> {
  if (running >= MAX_THREADS) {
    if (waiting.length >= MAX_QUEUE) throw new SpecBusyError();
    await new Promise<void>(r => waiting.push(r));
  }
  running++;
  try { return await parseInWorker(text, timeoutMs); }
  finally { running--; waiting.shift()?.(); }
}

function parseInWorker(text: string, timeoutMs: number): Promise<ApiModel> {
  return new Promise((resolve, reject) => {
    const w = new Worker(CODE, { eval: true, workerData: { text, mod: new URL('./spec.ts', import.meta.url).href }, resourceLimits: { maxOldGenerationSizeMb: 192 } });
    const timer = setTimeout(() => { void w.terminate(); reject(new SpecError(`Spec took longer than ${timeoutMs / 1000} s to read; simplify or split it`)); }, timeoutMs);
    w.once('message', (m: any) => { clearTimeout(timer); void w.terminate(); m.ok ? resolve(m.model) : reject(m.spec ? new SpecError(m.message) : new Error(m.message)); });
    // a thread that dies without answering must still free its slot (round 15)
    w.once('exit', code => { clearTimeout(timer); reject(new SpecError(`Spec reader stopped unexpectedly (${code})`)); });
    w.once('error', e => { clearTimeout(timer); reject(new SpecError(/memory/i.test(String(e)) ? 'Spec needs too much memory to read' : 'Spec could not be read')); });
  });
}
