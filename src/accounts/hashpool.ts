/**
 * Password hashing on DEDICATED threads (round 7 fix). Node's crypto.scrypt uses libuv's small shared thread pool, which
 * also serves file reads and DNS lookups: a login flood used to stall the whole server (3 ms -> 11 s). Here scrypt runs
 * synchronously inside a few worker threads of our own, with a bounded queue: when full, callers get HashBusyError at once
 * (HTTP 503 "busy, retry") instead of piling up.
 */
import { Worker } from 'node:worker_threads';
import { cpus } from 'node:os';

export class HashBusyError extends Error { constructor() { super('Too many sign-in requests right now. Try again in a moment.'); } }

const CODE = `
const { parentPort } = require('node:worker_threads');
const { scryptSync } = require('node:crypto');
parentPort.on('message', ({ id, pw, salt, N, r, p, keylen }) => {
  try { parentPort.postMessage({ id, key: scryptSync(pw, Buffer.from(salt), keylen, { N, r, p, maxmem: 256 * 1024 * 1024 }) }); }
  catch (e) { parentPort.postMessage({ id, error: String(e && e.message || e) }); }
});`;

interface Job { id: number; pw: string; salt: Buffer; N: number; r: number; p: number; keylen: number; ok: (b: Buffer) => void; fail: (e: Error) => void; }

class Pool {
  private workers: Array<{ w: Worker; busy: Job | null }> = [];
  private queue: Job[] = [];
  private seq = 0;
  constructor(private size: number, private maxQueue: number) {}
  private spawn() {
    // execArgv: [] -> the worker doesn't inherit loaders like --import tsx (whose message channel kept the process alive)
    const slot = { w: new Worker(CODE, { eval: true, execArgv: [] }), busy: null as Job | null };
    slot.w.on('message', (m: any) => { const j = slot.busy; slot.busy = null; slot.w.unref(); if (j) (m.error ? j.fail(new Error(m.error)) : j.ok(Buffer.from(m.key))); this.pump(); });
    slot.w.on('error', e => { const j = slot.busy; slot.busy = null; j?.fail(e as Error); this.workers = this.workers.filter(x => x !== slot); this.pump(); });
    // Idle threads must not keep the process alive; busy ones must. ('message' listeners re-ref a worker, so unref after them.)
    slot.w.unref();
    this.workers.push(slot);
    return slot;
  }
  private pump() {
    while (this.queue.length) {
      const free = this.workers.find(x => !x.busy) ?? (this.workers.length < this.size ? this.spawn() : undefined);
      if (!free) return;
      const j = this.queue.shift()!; free.busy = j; free.w.ref();
      free.w.postMessage({ id: j.id, pw: j.pw, salt: j.salt, N: j.N, r: j.r, p: j.p, keylen: j.keylen });
    }
  }
  run(pw: string, salt: Buffer, N: number, r: number, p: number, keylen: number) {
    if (this.queue.length >= this.maxQueue) return Promise.reject(new HashBusyError());
    return new Promise<Buffer>((ok, fail) => { this.queue.push({ id: ++this.seq, pw, salt, N, r, p, keylen, ok, fail }); this.pump(); });
  }
}

let pool: Pool | null = null;
export function scryptOnPool(pw: string, salt: Buffer, N: number, r: number, p: number, keylen: number) {
  pool ??= new Pool(Math.max(1, Number(process.env.TP_HASH_THREADS ?? Math.min(2, cpus().length))), Number(process.env.TP_HASH_QUEUE ?? 200));
  return pool.run(pw, salt, N, r, p, keylen);
}
