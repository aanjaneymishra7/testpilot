/**
 * Phase 1 step 6: storage for run files and baseline images, behind one small interface.
 * Today: local disk (TP_OUT_ROOT). Web and workers must see the SAME folder (one host, or a shared volume such as
 * NFS/EFS mounted at the same path on every host); checkSharedStorage() detects a split setup and reports it loudly.
 * A cloud store (S3-compatible) can implement the same interface later without changes to the callers.
 *
 * Keys look like "<run id>/report.md" or "baselines/<project id>/<sha>.png": safe characters only, no "..", no leading "/".
 * The local store never follows symlinks and never leaves its root.
 */
import { open, rm, realpath, mkdir, writeFile, readdir, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, sep, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';

export interface StoredFile { stream: Readable; size: number; close: () => Promise<void> }
export interface Storage {
  readonly kind: string;
  /** Opens a stored file for streaming, or null (missing, not a regular file, or outside the store). */
  open(key: string): Promise<StoredFile | null>;
  get(key: string): Promise<Buffer | null>;
  put(key: string, data: Buffer): Promise<void>;
  /** Deletes a key and everything under it (a run folder, a project's baselines). */
  remove(prefix: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

const KEY = /^[A-Za-z0-9._@-]{1,200}(\/[A-Za-z0-9._@-]{1,200}){0,8}$/;
export const validKey = (k: string) => typeof k === 'string' && k.length <= 1000 && KEY.test(k) && !k.split('/').some(p => p === '.' || p === '..');

export class LocalStorage implements Storage {
  readonly kind = 'local';
  constructor(readonly root: string) {}
  private path(key: string) { if (!validKey(key)) return null; return join(this.root, ...key.split('/')); }
  async open(key: string): Promise<StoredFile | null> {
    const p = this.path(key); if (!p) return null;
    try {
      const real = await realpath(p);
      if (!real.startsWith((await realpath(this.root)) + sep)) return null;       // a symlinked folder can't lead outside
      const fh = await open(p, constants.O_RDONLY | constants.O_NOFOLLOW);
      const st = await fh.stat(); if (!st.isFile()) { await fh.close(); return null; }
      return { stream: fh.createReadStream(), size: st.size, close: () => fh.close().catch(() => {}) };
    } catch { return null; }
  }
  /** Reads through the handle open() checked: no second path lookup, so a swap to a symlink in between can't be followed. */
  async get(key: string) {
    const f = await this.open(key); if (!f) return null;
    try { const chunks: Buffer[] = []; for await (const c of f.stream) chunks.push(c as Buffer); return Buffer.concat(chunks); } catch { return null; } finally { await f.close(); }
  }
  async put(key: string, data: Buffer) {
    const p = this.path(key); if (!p) throw new Error('invalid storage key');
    await mkdir(dirname(p), { recursive: true, mode: 0o700 }); await writeFile(p, data, { mode: 0o600 });
  }
  async remove(prefix: string) { const p = this.path(prefix); if (!p) return; await rm(p, { recursive: true, force: true }).catch(() => {}); }
  async exists(key: string) { const p = this.path(key); if (!p) return false; return !!(await lstat(p).catch(() => null)); }   // a symlink is not followed
}

const stores = new Map<string, Storage>();
export function storageFor(root: string): Storage { let s = stores.get(root); if (!s) { s = new LocalStorage(root); stores.set(root, s); } return s; }

/**
 * Shared-folder check (option a). Every process writes a probe file + a row; the web role reads the probes other
 * processes wrote. A probe row whose file is missing/wrong here means run files written there are invisible here.
 */
export async function writeProbe(db: { query: (q: string, p?: unknown[]) => Promise<any> }, root: string, role: string) {
  const host = `${process.env.HOSTNAME ?? 'host'}-${process.pid}`.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80); const token = randomBytes(16).toString('hex');
  await storageFor(root).put(`.probe/${host}`, Buffer.from(token));
  await db.query(`INSERT INTO storage_probes (host, role, token, at) VALUES ($1, $2, $3, now()) ON CONFLICT (host) DO UPDATE SET role = $2, token = $3, at = now()`, [host, role, token]);
  return host;
}
export async function checkSharedStorage(db: { query: (q: string, p?: unknown[]) => Promise<any> }, root: string): Promise<string[]> {
  const rows = (await db.query(`SELECT host, role, token FROM storage_probes WHERE at > now() - interval '15 minutes' ORDER BY host LIMIT 200`)).rows;
  const bad: string[] = [];
  for (const r of rows) { const got = await storageFor(root).get(`.probe/${r.host}`); if (!got || got.toString() !== r.token) bad.push(`${r.host} (${r.role})`); }
  return bad;
}
export async function listProbeFiles(root: string) { return readdir(join(root, '.probe')).catch(() => [] as string[]); }
/** Round 28: probes older than a day (restarted processes) are deleted: rows and files. */
export async function pruneProbes(db: { query: (q: string, p?: unknown[]) => Promise<any> }, root: string) {
  const old = (await db.query(`DELETE FROM storage_probes WHERE at < now() - interval '1 day' RETURNING host`)).rows.map((r: any) => r.host as string);
  for (const h of old) await storageFor(root).remove(`.probe/${h}`);
  const live = new Set((await db.query(`SELECT host FROM storage_probes`)).rows.map((r: any) => r.host));
  for (const f of (await listProbeFiles(root)).slice(0, 1000)) {   // orphan files: only when old (a new probe's file is written just before its row)
    if (live.has(f) || !validKey(`.probe/${f}`)) continue;
    const st = await lstat(join(root, '.probe', f)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 86_400_000) await storageFor(root).remove(`.probe/${f}`);
  }
  return old.length;
}
