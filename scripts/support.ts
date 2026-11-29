/**
 * Operator support tool (Phase 8, part). Runs on a server with DATABASE_URL; never exposed over HTTP.
 *   node --import tsx scripts/support.ts find <email | org name part>
 *   node --import tsx scripts/support.ts show <orgId>
 *   node --import tsx scripts/support.ts set-plan <orgId> <free|pro|team> --by <operator> --reason "<why>"
 *   node --import tsx scripts/support.ts history <orgId>
 *   node --import tsx scripts/support.ts feedback [days, default 7]      (beta feedback, newest first)
 *   node --import tsx scripts/support.ts beta-codes                    (accounts created per invite code)
 * Every plan change is written to plan_changes (who, why, from, to) in the same transaction as the change.
 */
import { createDb } from '../src/db/db.js';
import { planSummary, setPlanManually } from '../src/orgs/plans.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const [cmd, ...rest] = process.argv.slice(2);
const flag = (n: string) => { const i = rest.indexOf('--' + n); if (i < 0) return undefined; const v = rest[i + 1] ?? ''; return v.startsWith('--') ? '' : v; };   // a following flag is not a value
const die = (m: string, code = 2): never => { console.error(`support: ${m}`); process.exit(code); };
const out = (x: unknown) => console.log(JSON.stringify(x, null, 2));

const db = createDb();
try {
  if (cmd === 'find') {
    const q = String(rest[0] ?? '').trim(); if (q.length < 3 || q.length > 200) die('find needs at least 3 characters');
    out((await db.query(`SELECT DISTINCT o.id, o.name, o.plan, o.created_at FROM orgs o
      LEFT JOIN memberships m ON m.org_id = o.id LEFT JOIN users u ON u.id = m.user_id
      WHERE o.name ILIKE '%' || $1 || '%' OR lower(u.email) = lower($2) ORDER BY o.created_at DESC LIMIT 20`, [q.replace(/[%_\\]/g, m => '\\' + m), q])).rows);   // escaped for ILIKE, raw for the exact email
  } else if (cmd === 'feedback') {
    const days = rest[0] === undefined ? 7 : Number(rest[0]); if (!Number.isInteger(days) || days < 1 || days > 3650) die('feedback [days]: days must be a whole number from 1');
    out((await db.query(`SELECT at, email, rating, page, org_id, message FROM feedback WHERE at > now() - make_interval(days => $1) ORDER BY at DESC LIMIT 500`, [days])).rows);
  } else if (cmd === 'beta-codes') {
    out((await db.query(`SELECT code, count(*)::int AS accounts, max(at) AS last_used FROM beta_signups GROUP BY code ORDER BY code`)).rows);
  } else if (cmd === 'show' || cmd === 'history') {
    const org = rest[0] ?? ''; if (!UUID.test(org)) die(`${cmd} <orgId>`);
    const o = (await db.query(`SELECT id, name, plan, created_at FROM orgs WHERE id = $1`, [org])).rows[0]; if (!o) die('org not found', 1);
    if (cmd === 'history') out((await db.query(`SELECT from_plan, to_plan, by_operator, reason, at FROM plan_changes WHERE org_id = $1 ORDER BY at DESC, id DESC LIMIT 100`, [org])).rows);
    else out({ ...o, owners: (await db.query(`SELECT u.email FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.role = 'owner'`, [org])).rows.map(r => r.email), ...(await planSummary(db, org, true)) });
  } else if (cmd === 'set-plan') {
    const [org, plan] = rest; if (!UUID.test(org ?? '')) die('set-plan <orgId> <plan> --by <operator> --reason "<why>"');
    const r = await setPlanManually(db, org, String(plan ?? ''), flag('by') ?? '', flag('reason') ?? '').catch((e: Error) => die(e.message));
    out(r);
  } else die('commands: find, show, set-plan, history, feedback, beta-codes');
} finally { await db.end(); }
