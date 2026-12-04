/**
 * SCOPE-15: personal preferences, stored on the account (users.settings) so they follow the person to every device.
 * Only known keys with allowed values are ever stored; anything else is refused whole (nothing is saved).
 */
import type { Db } from '../db/db.js';

export interface Settings {
  theme: 'system' | 'light' | 'dark';
  motion: 'system' | 'reduce' | 'full';
  timeZone: string;                    // 'auto' or an IANA zone
  clock: 'auto' | '12' | '24';
  dateStyle: 'auto' | 'dmy' | 'mdy' | 'ymd';
  startOrg: string | null;             // an organisation the person belongs to, or null = the organisation list
  startView: 'runs' | 'projects';
}

export const DEFAULT_SETTINGS: Settings = { theme: 'system', motion: 'system', timeZone: 'auto', clock: 'auto', dateStyle: 'auto', startOrg: null, startView: 'runs' };

const ONE_OF: Record<string, readonly string[]> = {
  theme: ['system', 'light', 'dark'], motion: ['system', 'reduce', 'full'], clock: ['auto', '12', '24'],
  dateStyle: ['auto', 'dmy', 'mdy', 'ymd'], startView: ['runs', 'projects'],
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class SettingsError extends Error { constructor(message: string) { super(message); } }

export function validTimeZone(z: string) {
  if (z === 'auto') return true;
  if (!/^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+){0,2}$/.test(z) || z.length > 64) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: z }); return true; } catch { return false; }
}

/** Stored settings on top of the defaults; values that are no longer valid fall back to the default. */
export function withDefaults(stored: unknown): Settings {
  const s = { ...DEFAULT_SETTINGS };
  if (!stored || typeof stored !== 'object') return s;
  const o = stored as Record<string, unknown>;
  for (const k of Object.keys(ONE_OF)) if (typeof o[k] === 'string' && ONE_OF[k].includes(o[k] as string)) (s as any)[k] = o[k];
  if (typeof o.timeZone === 'string' && validTimeZone(o.timeZone)) s.timeZone = o.timeZone;
  if (typeof o.startOrg === 'string' && UUID.test(o.startOrg)) s.startOrg = o.startOrg;
  return s;
}

export class UserSettings {
  constructor(private db: Db) {}

  /** The person's settings. A start organisation they no longer belong to reads as null (the organisation list). */
  async get(userId: string): Promise<Settings> {
    const r = (await this.db.query(`SELECT u.settings,
        EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.org_id::text = u.settings->>'startOrg') AS member
      FROM users u WHERE u.id = $1`, [userId])).rows[0];
    const s = withDefaults(r?.settings);
    if (s.startOrg && !r.member) s.startOrg = null;
    return s;
  }

  /** Any subset of the keys. Every key and value is checked first; one bad one and nothing is saved. */
  async update(userId: string, patch: unknown): Promise<Settings> {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new SettingsError('Send the settings to change as an object.');
    const p = patch as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(p)) {
      if (k in ONE_OF) {
        if (typeof v !== 'string' || !ONE_OF[k].includes(v)) throw new SettingsError(`${k} must be one of: ${ONE_OF[k].join(', ')}.`);
        clean[k] = v;
      } else if (k === 'timeZone') {
        if (typeof v !== 'string' || !validTimeZone(v)) throw new SettingsError('timeZone must be "auto" or a time zone such as Asia/Kolkata.');
        clean[k] = v;
      } else if (k === 'startOrg') {
        if (v === null) { clean[k] = null; continue; }
        if (typeof v !== 'string' || !UUID.test(v)) throw new SettingsError('startOrg must be one of your organisations, or null.');
        const m = await this.db.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND org_id = $2`, [userId, v]);
        if (!m.rows[0]) throw new SettingsError('startOrg must be one of your organisations, or null.');
        clean[k] = v;
      } else {
        throw new SettingsError(`Unknown setting "${k.slice(0, 40)}".`);
      }
    }
    if (Object.keys(clean).length) {
      // merge, then drop anything that isn't a known key (old or hand-edited rows can't smuggle data back out)
      await this.db.query(`UPDATE users SET settings = (
          SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM jsonb_each(settings || $2::jsonb) WHERE key = ANY($3::text[])
        ) WHERE id = $1`, [userId, JSON.stringify(clean), Object.keys(DEFAULT_SETTINGS)]);
    }
    return this.get(userId);
  }
}
