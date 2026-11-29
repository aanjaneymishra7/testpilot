/**
 * Phase 12: always-on. Scheduled project runs, alerts (email / Slack / webhook / WhatsApp), uptime checks, status badge.
 * (tested: test/phase1x-*.test.ts); see REVIEW-RESPONSE.md.
 *  - Alerts fire on CHANGE only (ok → failing, failing → ok), per project and source (runs, or one uptime check).
 *  - Messages contain only our own wording, the project name, counts and a link to TestPilot: nothing from the tested site.
 *  - Every outbound request (Slack, webhooks, WhatsApp, uptime pings) goes through guardedFetch: no private/metadata
 *    addresses, bounded redirects, timeouts. Channel targets are stored encrypted; lists show a masked label only.
 *  - Delivery goes through alert_outbox (retries with backoff, at most 5 attempts).
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { Db } from '../db/db.js';
import type { Mailer } from '../accounts/mailer.js';
import type { SecretBox } from '../platform/secrets.js';
import { guardedFetch, type GuardOptions } from '../net/guard.js';
import { OrgError, UUID } from '../orgs/service.js';
import { runExclusive } from '../platform/scheduler.js';

export const ALWAYS_ON_LIMITS = { channelsPerProject: 10, uptimePerProject: 5, minScheduleMin: 60, minUptimeSec: 60, timeoutMs: 10_000, outboxAttempts: 5, eventsDays: 30 };
export interface WhatsAppConfig { token: string; phoneNumberId: string; api?: string }
type Kind = 'email' | 'slack' | 'webhook' | 'whatsapp';
const AAD = (id: string) => 'alert:' + id;

export class AlwaysOn {
  constructor(private db: Db, private box: SecretBox, private o: { appUrl: string; guard?: GuardOptions; mailer?: Mailer; whatsapp?: WhatsAppConfig; now?: () => Date }) {}
  private now() { return this.o.now?.() ?? new Date(); }
  /** 'due' comparisons use the database clock unless a test clock is set (JS ms vs Postgres µs could skip a due row). */
  private dueAt() { return this.o.now ? this.o.now() : null; }
  private async project(orgId: string, pid: string) {
    if (!UUID.test(pid)) throw new OrgError('not_found', 404, 'not found');
    const p = (await this.db.query(`SELECT id, name FROM projects WHERE id = $1 AND org_id = $2`, [pid, orgId])).rows[0];
    if (!p) throw new OrgError('not_found', 404, 'not found'); return p as { id: string; name: string };
  }

  // ---------- schedules ----------
  async getSchedule(orgId: string, pid: string) { await this.project(orgId, pid); return (await this.db.query(`SELECT every_minutes, next_at, last_error FROM project_schedules WHERE project_id = $1`, [pid])).rows[0] ?? null; }
  async setSchedule(orgId: string, pid: string, userId: string, everyMinutes: unknown) {
    await this.project(orgId, pid);
    if (everyMinutes === null) { await this.db.query(`DELETE FROM project_schedules WHERE project_id = $1 AND org_id = $2`, [pid, orgId]); return null; }
    const m = Number(everyMinutes);
    if (!Number.isInteger(m) || m < ALWAYS_ON_LIMITS.minScheduleMin || m > 10080) throw new OrgError('bad_request', 400, 'Run every 60 minutes to 7 days (10080 minutes).');
    return (await this.db.query(`INSERT INTO project_schedules (project_id, org_id, every_minutes, next_at, created_by) VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (project_id) DO UPDATE SET every_minutes = $3, next_at = $4, created_by = $5, last_error = NULL RETURNING every_minutes, next_at`,
      [pid, orgId, m, new Date(+this.now() + m * 60_000), userId])).rows[0];
  }
  /** Starts due scheduled runs (FOR UPDATE SKIP LOCKED: safe with several schedulers). The normal run caps apply. */
  async runDueSchedules(start: (orgId: string, pid: string, actor: { userId?: string }) => Promise<unknown>) {
    const c = await this.db.connect(); let n = 0;
    try {
      await c.query('BEGIN');
      const due = (await c.query(`SELECT project_id, org_id, every_minutes, created_by FROM project_schedules WHERE next_at <= coalesce($1::timestamptz, now()) ORDER BY next_at LIMIT 20 FOR UPDATE SKIP LOCKED`, [this.dueAt()])).rows;
      for (const s of due) {
        let err: string | null = null;
        try { if (!s.created_by || !(await c.query(`SELECT 1 FROM memberships WHERE org_id = $1 AND user_id = $2`, [s.org_id, s.created_by])).rows[0]) throw new Error('The person who set this schedule is no longer in the organisation; an owner must save it again.');
          await start(s.org_id, s.project_id, { userId: s.created_by ?? undefined }); n++; } catch (e: any) { err = String(e?.message ?? e).slice(0, 300); }
        await c.query(`UPDATE project_schedules SET next_at = $2, last_error = $3 WHERE project_id = $1`, [s.project_id, new Date(+this.now() + s.every_minutes * 60_000), err]);
      }
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    return n;
  }

  // ---------- alert channels ----------
  async listChannels(orgId: string, pid: string) { await this.project(orgId, pid); return (await this.db.query(`SELECT id, kind, label, created_at FROM alert_channels WHERE project_id = $1 AND org_id = $2 ORDER BY created_at`, [pid, orgId])).rows; }
  async addChannel(orgId: string, pid: string, b: any) {
    await this.project(orgId, pid);
    const kind = b?.kind as Kind; const target = typeof b?.target === 'string' ? b.target.trim() : '';
    let label = ''; const data: Record<string, string> = { target };
    if (kind === 'email') { if (!/^[^\s@<>]{1,64}@[^\s@<>]{1,200}\.[A-Za-z]{2,}$/.test(target)) throw new OrgError('bad_request', 400, 'Enter a valid email address.'); label = target.toLowerCase(); data.target = label; }
    else if (kind === 'slack') { if (!/^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,200}$/.test(target)) throw new OrgError('bad_request', 400, 'Paste a Slack incoming-webhook URL (https://hooks.slack.com/services/…).'); label = 'Slack …' + target.slice(-6); }
    else if (kind === 'webhook') { let u: URL; try { u = new URL(target); } catch { throw new OrgError('bad_request', 400, 'Enter a valid https URL.'); }
      if (u.protocol !== 'https:' || u.username || u.password || target.length > 2000) throw new OrgError('bad_request', 400, 'Webhooks must use https and no credentials in the URL.');
      label = u.host + ' (webhook)'; data.secret = randomBytes(24).toString('hex'); }
    else if (kind === 'whatsapp') { if (!this.o.whatsapp) throw new OrgError('not_configured', 400, 'WhatsApp alerts need a WhatsApp Business account on this server (WHATSAPP_TOKEN, WHATSAPP_PHONE_ID).');
      const num = target.replace(/[\s()-]/g, ''); if (!/^\+[1-9]\d{7,14}$/.test(num)) throw new OrgError('bad_request', 400, 'Enter the number with country code, e.g. +919876543210.'); data.target = num; label = 'WhatsApp …' + num.slice(-4); }
    else throw new OrgError('bad_request', 400, 'kind must be email, slack, webhook or whatsapp');
    const c = await this.db.connect();
    try {
      await c.query('BEGIN'); await c.query(`SELECT 1 FROM projects WHERE id = $1 FOR UPDATE`, [pid]);
      if ((await c.query(`SELECT count(*)::int n FROM alert_channels WHERE project_id = $1`, [pid])).rows[0].n >= ALWAYS_ON_LIMITS.channelsPerProject) throw new OrgError('too_many', 400, `At most ${ALWAYS_ON_LIMITS.channelsPerProject} alert channels per project.`);
      const id = (await c.query(`SELECT gen_random_uuid() AS id`)).rows[0].id;
      await c.query(`INSERT INTO alert_channels (id, org_id, project_id, kind, label, target_enc) VALUES ($1,$2,$3,$4,$5,$6)`, [id, orgId, pid, kind, label, this.box.seal(AAD(id), data)]);
      await c.query('COMMIT');
      return { id, kind, label, ...(data.secret ? { signingSecret: data.secret } : {}) };   // the webhook secret is shown once
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }
  async removeChannel(orgId: string, pid: string, id: string) { await this.project(orgId, pid); if (!UUID.test(id)) return false; return ((await this.db.query(`DELETE FROM alert_channels WHERE id = $1 AND project_id = $2 AND org_id = $3`, [id, pid, orgId])).rowCount ?? 0) > 0; }
  async testChannel(orgId: string, pid: string, id: string) {
    const p = await this.project(orgId, pid); if (!UUID.test(id)) throw new OrgError('not_found', 404, 'not found');
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      // one test at a time per project (concurrent requests can't all pass the count)
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('alert-test:' || $1))`, [pid]);
      const ch = (await c.query(`SELECT target_enc FROM alert_channels WHERE id = $1 AND project_id = $2 AND org_id = $3`, [id, pid, orgId])).rows[0];
      if (!ch) throw new OrgError('not_found', 404, 'not found');
      // the log outlives the channel, so deleting and re-adding it doesn't reset the limit; per project and per address (org-wide)
      const mac = this.box.mac('alert-test|' + this.box.open<{ target: string }>(AAD(id), ch.target_enc).target.trim().toLowerCase());
      const n = (await c.query(`SELECT (SELECT count(*) FROM alert_test_log WHERE project_id = $1 AND at > now() - interval '1 hour')::int AS p,
        (SELECT count(*) FROM alert_test_log WHERE org_id = $2 AND target_mac = $3 AND at > now() - interval '1 hour')::int AS t`, [pid, orgId, mac])).rows[0];
      if (n.p >= 5 || n.t >= 5) throw new OrgError('rate_limited', 429, 'At most 5 test alerts per project (and per address) per hour.');
      await c.query(`INSERT INTO alert_test_log (org_id, project_id, target_mac) VALUES ($1, $2, $3)`, [orgId, pid, mac]);
      await c.query(`INSERT INTO alert_outbox (org_id, channel_id, payload) VALUES ($1, $2, $3)`, [orgId, id, { kind: 'test', project: p.name, projectId: pid }]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
  }


  /** Records a state for a project source; queues alerts only when it CHANGES (first ever state: only if failing). */
  async report(orgId: string, pid: string, source: string, state: 'ok' | 'failing', info: Record<string, unknown>) {
    // read the old state under a row lock, then write the new one (round 29: a CTE can't see its own row's old value)
    const c = await this.db.connect(); let before: string | null = null;
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO alert_state (project_id, source, state) VALUES ($1, $2, 'new') ON CONFLICT DO NOTHING`, [pid, source]);
      before = (await c.query(`SELECT state FROM alert_state WHERE project_id = $1 AND source = $2 FOR UPDATE`, [pid, source])).rows[0]?.state ?? null;
      if (before === 'new') before = null;
      await c.query(`UPDATE alert_state SET state = $3, changed_at = CASE WHEN state = $3 THEN changed_at ELSE now() END WHERE project_id = $1 AND source = $2`, [pid, source, state]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
    if (before === state || (before == null && state !== 'failing')) return 0;   // no change (a first-ever OK isn't news)
    const name = (await this.db.query(`SELECT name FROM projects WHERE id = $1`, [pid])).rows[0]?.name ?? 'project';
    const r = await this.db.query(`INSERT INTO alert_outbox (org_id, channel_id, payload) SELECT org_id, id, $3 FROM alert_channels WHERE project_id = $1 AND org_id = $2`,
      [pid, orgId, { kind: state === 'failing' ? 'failing' : 'recovered', source, project: name, projectId: pid, ...info }]);
    return r.rowCount ?? 0;
  }

  // ---------- delivery ----------
  private text(p: any) {
    const link = p.runId ? `${this.o.appUrl}/app/orgs/${p.orgId}/runs/${p.runId}` : `${this.o.appUrl}/app/orgs/${p.orgId}/projects/${p.projectId}`;
    const what = String(p.source ?? '').startsWith('uptime') ? `the page check (${p.path ?? '/'})` : 'tests';
    const name = String(p.project).replace(/[<>&*_`~|\n\r]/g, ' ').slice(0, 80);
    if (p.kind === 'test') return { subject: `TestPilot test alert: ${name}`, body: `This is a test alert from TestPilot for "${name}". Alerts are working.\n${link}` };
    if (p.kind === 'failing') return { subject: `❌ ${name}: ${what} failing`, body: `TestPilot: ${what} for "${name}" started failing${p.counts ? ` (${p.counts})` : ''}.\n${link}` };
    return { subject: `✅ ${name}: ${what} back to normal`, body: `TestPilot: ${what} for "${name}" are passing again.\n${link}` };
  }
  async deliverDue(limit = 50) {
    const rows = (await this.db.query(`SELECT o.id, o.org_id, o.payload, o.attempts, c.id AS cid, c.kind, c.target_enc FROM alert_outbox o JOIN alert_channels c ON c.id = o.channel_id
      WHERE o.sent_at IS NULL AND o.next_at <= coalesce($1::timestamptz, now()) AND o.attempts < $2 ORDER BY o.id LIMIT $3`, [this.dueAt(), ALWAYS_ON_LIMITS.outboxAttempts, limit])).rows;
    let sent = 0;
    for (const r of rows) {
      // claim: bump attempts first so another scheduler skips it
      const ok = (await this.db.query(`UPDATE alert_outbox SET attempts = attempts + 1, next_at = $3 WHERE id = $1 AND attempts = $2 AND sent_at IS NULL`, [r.id, r.attempts, new Date(+this.now() + 60_000 * 2 ** r.attempts)])).rowCount;
      if (!ok) continue;
      try {
        const t = this.box.open<{ target: string; secret?: string }>(AAD(r.cid), r.target_enc);
        await this.send(r.kind, t, this.text({ ...r.payload, orgId: r.org_id }), { ...r.payload, orgId: r.org_id });
        await this.db.query(`UPDATE alert_outbox SET sent_at = now(), last_error = NULL WHERE id = $1`, [r.id]); sent++;
      } catch (e: any) { await this.db.query(`UPDATE alert_outbox SET last_error = $2 WHERE id = $1`, [r.id, String(e?.message ?? e).slice(0, 300)]); }
    }
    await this.db.query(`DELETE FROM alert_outbox WHERE (sent_at IS NOT NULL OR attempts >= $1) AND next_at < now() - interval '7 days'`, [ALWAYS_ON_LIMITS.outboxAttempts]);
    return sent;
  }
  private async post(url: string, body: string, headers: Record<string, string>) {
    const res = await guardedFetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, signal: AbortSignal.timeout(ALWAYS_ON_LIMITS.timeoutMs) }, this.o.guard ?? {}, 0, 64 * 1024);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
  private async send(kind: Kind, t: { target: string; secret?: string }, m: { subject: string; body: string }, p: any) {
    if (kind === 'email') { if (!this.o.mailer) throw new Error('email is not configured'); return this.o.mailer.send({ to: t.target, subject: m.subject, text: m.body }); }
    if (kind === 'slack') return this.post(t.target, JSON.stringify({ text: `*${m.subject}*\n${m.body}` }), {});
    if (kind === 'webhook') { const body = JSON.stringify({ event: p.kind, project: { id: p.projectId, name: p.project }, source: p.source, runId: p.runId, counts: p.counts, at: new Date().toISOString() });
      const ts = String(Math.floor(Date.now() / 1000));
      return this.post(t.target, body, { 'x-testpilot-timestamp': ts, 'x-testpilot-signature': 'sha256=' + createHmac('sha256', t.secret!).update(ts + '.' + body).digest('hex') }); }
    if (kind === 'whatsapp') { const w = this.o.whatsapp; if (!w) throw new Error('WhatsApp is not configured');
      return this.post(`${w.api ?? 'https://graph.facebook.com/v20.0'}/${encodeURIComponent(w.phoneNumberId)}/messages`, JSON.stringify({ messaging_product: 'whatsapp', to: t.target.slice(1), type: 'text', text: { body: `${m.subject}\n${m.body}`.slice(0, 1000) } }), { authorization: 'Bearer ' + w.token }); }
  }

  // ---------- uptime ----------
  async listUptime(orgId: string, pid: string) { await this.project(orgId, pid); return (await this.db.query(`SELECT id, url, every_sec, last_ok, last_status, last_ms, last_at, down_since FROM uptime_checks WHERE project_id = $1 AND org_id = $2 ORDER BY url`, [pid, orgId])).rows; }
  async addUptime(orgId: string, pid: string, b: any, projectUrl: string) {
    await this.project(orgId, pid);
    let u: URL; try { u = new URL(String(b?.path ?? '/'), projectUrl); } catch { throw new OrgError('bad_request', 400, 'Not a valid address.'); }
    if (u.origin !== new URL(projectUrl).origin) throw new OrgError('bad_request', 400, 'Uptime checks stay on the project site.');
    const every = Number(b?.everySec ?? 300); if (!Number.isInteger(every) || every < ALWAYS_ON_LIMITS.minUptimeSec || every > 3600) throw new OrgError('bad_request', 400, 'Check every 60 to 3600 seconds.');
    if ((await this.db.query(`SELECT count(*)::int n FROM uptime_checks WHERE project_id = $1`, [pid])).rows[0].n >= ALWAYS_ON_LIMITS.uptimePerProject) throw new OrgError('too_many', 400, `At most ${ALWAYS_ON_LIMITS.uptimePerProject} uptime checks per project.`);
    return (await this.db.query(`INSERT INTO uptime_checks (org_id, project_id, url, every_sec) VALUES ($1,$2,$3,$4) RETURNING id, url, every_sec`, [orgId, pid, u.href, every])).rows[0];
  }
  async removeUptime(orgId: string, pid: string, id: string) { await this.project(orgId, pid); if (!UUID.test(id)) return false; return ((await this.db.query(`DELETE FROM uptime_checks WHERE id = $1 AND project_id = $2 AND org_id = $3`, [id, pid, orgId])).rowCount ?? 0) > 0; }
  async uptimeHistory(orgId: string, pid: string, id: string) {
    await this.project(orgId, pid); if (!UUID.test(id)) throw new OrgError('not_found', 404, 'not found');
    const c = (await this.db.query(`SELECT 1 FROM uptime_checks WHERE id = $1 AND project_id = $2 AND org_id = $3`, [id, pid, orgId])).rows[0]; if (!c) throw new OrgError('not_found', 404, 'not found');
    const s = (await this.db.query(`SELECT count(*)::int total, count(*) FILTER (WHERE ok)::int up FROM uptime_events WHERE check_id = $1 AND at > now() - interval '30 days'`, [id])).rows[0];
    return { uptime30d: s.total ? Math.round(s.up / s.total * 10000) / 100 : null, checks30d: s.total,
      recent: (await this.db.query(`SELECT at, ok, status, ms FROM uptime_events WHERE check_id = $1 ORDER BY at DESC LIMIT 100`, [id])).rows };
  }
  /** Pings due checks (GET, no cookies, guarded, 10 s timeout). Down = 2 failures in a row (one blip doesn't alert). */
  async runDueUptime(limit = 50) {
    const due = (await this.db.query(`UPDATE uptime_checks SET next_at = now() + make_interval(secs => every_sec) WHERE id IN (
      SELECT id FROM uptime_checks WHERE next_at <= coalesce($1::timestamptz, now())
        AND org_id NOT IN (SELECT id FROM orgs WHERE suspended_at IS NOT NULL) ORDER BY next_at LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING id, org_id, project_id, url, fails, down_since`, [this.dueAt(), limit])).rows;
    await Promise.all(due.map(async c => {
      const t0 = Date.now(); let status = 0;
      try { const r = await guardedFetch(c.url, { method: 'GET', headers: { 'user-agent': 'TestPilot-Uptime/1.0' }, signal: AbortSignal.timeout(ALWAYS_ON_LIMITS.timeoutMs) }, this.o.guard ?? {}, 3, 256 * 1024); status = r.status; await r.arrayBuffer().catch(() => {}); } catch { status = 0; }
      const ms = Date.now() - t0, ok = status >= 200 && status < 400, fails = ok ? 0 : c.fails + 1;
      await this.db.query(`UPDATE uptime_checks SET last_ok = $2, last_status = $3, last_ms = $4, last_at = now(), fails = $5,
        down_since = CASE WHEN $2 THEN NULL WHEN $5 >= 2 THEN coalesce(down_since, now()) ELSE down_since END WHERE id = $1`, [c.id, ok, status || null, ms, fails]);
      await this.db.query(`INSERT INTO uptime_events (check_id, ok, status, ms) VALUES ($1, $2, $3, $4)`, [c.id, ok, status || null, ms]);
      const path = (() => { try { const u = new URL(c.url); return u.pathname; } catch { return '/'; } })();
      if (ok || fails >= 2) await this.report(c.org_id, c.project_id, 'uptime:' + c.id, ok ? 'ok' : 'failing', { path, counts: ok ? undefined : status ? `HTTP ${status}` : 'no response' });
    }));
    await this.db.query(`DELETE FROM uptime_events WHERE at < now() - make_interval(days => $1)`, [ALWAYS_ON_LIMITS.eventsDays]);
    return due.length;
  }

  // ---------- badge ----------
  async badgeToken(orgId: string, pid: string, rotate = false) {
    await this.project(orgId, pid);
    const cur = (await this.db.query(`SELECT badge_token FROM projects WHERE id = $1`, [pid])).rows[0]?.badge_token;
    if (cur && !rotate) return cur as string;
    const t = randomBytes(18).toString('base64url'); await this.db.query(`UPDATE projects SET badge_token = $2 WHERE id = $1`, [pid, t]); return t;
  }
  async badge(token: string) {
    if (!/^[A-Za-z0-9_-]{24}$/.test(token)) return null;
    const p = (await this.db.query(`SELECT id FROM projects WHERE badge_token = $1`, [token])).rows[0]; if (!p) return null;
    const last = (await this.db.query(`SELECT status FROM runs WHERE project_id = $1 AND status IN ('passed', 'failed', 'error') ORDER BY finished_at DESC LIMIT 1`, [p.id])).rows[0]?.status;
    const up = (await this.db.query(`SELECT count(*)::int total, count(*) FILTER (WHERE e.ok)::int up FROM uptime_events e JOIN uptime_checks c ON c.id = e.check_id WHERE c.project_id = $1 AND e.at > now() - interval '30 days'`, [p.id])).rows[0];
    const [label, value, color] = up.total ? ['uptime', `${(up.up / up.total * 100).toFixed(2)}%`, up.up / up.total >= 0.99 ? '#3fb950' : up.up / up.total >= 0.95 ? '#d29922' : '#f85149']
      : ['testpilot', last === 'passed' ? 'passing' : last ? 'failing' : 'no runs', last === 'passed' ? '#3fb950' : last ? '#f85149' : '#8b949e'];
    const w1 = 8 + label.length * 7, w2 = 8 + value.length * 7;
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w1 + w2}" height="20" role="img" aria-label="${label}: ${value}"><rect width="${w1}" height="20" fill="#555"/><rect x="${w1}" width="${w2}" height="20" fill="${color}"/><g fill="#fff" font-family="Verdana,sans-serif" font-size="11"><text x="5" y="14">${label}</text><text x="${w1 + 4}" y="14">${value}</text></g></svg>`;
  }

  /** Called when a run finishes: project runs feed the 'runs' alert state (passed = ok; failed/error = failing). */
  async reportRun(runId: string, orgId: string) {
    const r = (await this.db.query(`SELECT project_id, status FROM runs WHERE id = $1 AND org_id = $2`, [runId, orgId])).rows[0];
    if (!r?.project_id || !['passed', 'failed', 'error'].includes(r.status)) return 0;
    const c = (await this.db.query(`SELECT count(*) FILTER (WHERE severity IN ('critical', 'major') AND muted_by IS NULL)::int AS serious FROM findings WHERE run_id = $1 AND org_id = $2`, [runId, orgId])).rows[0];
    return this.report(orgId, r.project_id, 'runs', r.status === 'passed' ? 'ok' : 'failing', { runId, counts: r.status === 'error' ? 'the run could not finish' : `${c.serious} serious issue(s)` });
  }
  /** Scheduler jobs (each takes its own lock; safe with several schedulers). */
  jobs(start: (orgId: string, pid: string, actor: { userId?: string }) => Promise<unknown>): Array<[string, number, () => Promise<unknown>]> {
    return [['schedules', 60_000, () => this.runDueSchedules(start)], ['uptime', 30_000, () => this.runDueUptime()], ['alerts', 30_000, () => this.deliverDue()]];
  }
}
export { runExclusive };
