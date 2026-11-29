/**
 * Phase 6 step 1: host-neutral pull/merge-request rules (moved out of the Phase 3 GitHub code, unchanged in behaviour).
 * Every host adapter (GitHub, GitLab, Bitbucket) gets the SAME safety:
 *  - one webhook at a time per org (try-lock, no parked connections), so replay / fork-cap / superseding can't race
 *  - replay protection on host + repo + commit + preview URL (delivery ids aren't signed)
 *  - untrusted (fork / preview) runs: read-only, no login, at most 2 in progress per org
 *  - a newer push cancels the PR's older unfinished runs
 *  - green ONLY for a run that finished and compared; cancelled / unfinished = error; untrusted without baseline = pending
 *  - ONE comment per PR, updated in place, built only from our wording + sanitised keys (adapter.safe)
 */
import type { Db } from '../db/db.js';
import { OrgError } from '../orgs/service.js';
import type { SecretBox } from '../platform/secrets.js';
import { signedFileUrl } from './signed-files.js';
import type { Projects } from '../visual/projects.js';

export type Host = 'github' | 'gitlab' | 'bitbucket';
export type State = 'pending' | 'success' | 'failure' | 'error';
export interface Link { orgId: string; projectId: string; repoKey: string; [k: string]: unknown; }
export interface HostEvent { sha: string; pr: number | null; fork: boolean; url?: string; }

export interface Adapter {
  readonly host: Host;
  findLink(repoKey: string): Promise<Link | undefined>;
  setStatus(link: Link, sha: string, state: State, description: string, targetUrl: string): Promise<unknown>;
  commentId(link: Link, pr: number): Promise<string | undefined>;
  postComment(link: Link, pr: number, body: string): Promise<string>;
  editComment(link: Link, pr: number, commentId: string, body: string): Promise<unknown>;
  /** Inline code span that can't be escaped and can't mention / link / trigger host commands. */
  safe(s: string): string;
}

/** Runs from before Phase 6 have no host field: they are GitHub's. */
const HOST_SQL = `coalesce(github->>'host', 'github')`;

export class CodeHostCore {
  constructor(private db: Db, private projects: Projects, private appUrl: string, private box?: SecretBox) {}

  /** Handles a verified, first-seen webhook. parse() runs under the org lock and returns an event or a reason to ignore. */
  async handle(a: Adapter, repoKey: string, parse: () => HostEvent | string | Promise<HostEvent | string>): Promise<string> {
    const link = await a.findLink(repoKey);
    if (!link) return 'ignored: repo not linked';
    const org = link.orgId;
    const deadline = Date.now() + 20_000;
    for (;;) {
      const c = await this.db.connect();
      const got = (await c.query(`SELECT pg_try_advisory_lock(815300, hashtext($1)) AS ok`, [org])).rows[0].ok;
      if (got) {
        try { return await this.handleLocked(a, repoKey, parse); }
        finally { await c.query(`SELECT pg_advisory_unlock(815300, hashtext($1))`, [org]).catch(() => {}); c.release(); }
      }
      c.release();
      if (Date.now() > deadline) throw new OrgError('busy', 503, 'Busy: try again');
      await new Promise(r => setTimeout(r, 50 + Math.random() * 100));
    }
  }

  private async handleLocked(a: Adapter, repoKey: string, parse: () => HostEvent | string | Promise<HostEvent | string>): Promise<string> {
    const link = await a.findLink(repoKey);   // re-read under the lock
    if (!link) return 'ignored: repo not linked';
    const ev = await parse();
    if (typeof ev === 'string') return ev;
    const { sha, pr, fork, url } = ev;
    if ((await this.db.query(`SELECT 1 FROM runs WHERE org_id = $1 AND ${HOST_SQL} = $5 AND github->>'repoId' = $2 AND github->>'sha' = $3 AND coalesce(github->>'url', '') = coalesce($4, '')`,
      [link.orgId, repoKey, sha, url ?? null, a.host])).rows[0]) return 'ignored: commit already tested';
    if (fork && (await this.db.query(`SELECT count(*)::int n FROM runs WHERE org_id = $1 AND status IN ('queued','running') AND (github->>'fork')::boolean`, [link.orgId])).rows[0].n >= 2)
      return 'ignored: too many untrusted runs in progress';
    if (pr) {
      await this.db.query(`UPDATE runs SET status = 'cancelled', finished_at = now(), secrets_enc = NULL, error = 'Superseded by a newer push' WHERE org_id = $1 AND status = 'queued' AND ${HOST_SQL} = $4 AND github->>'repoId' = $2 AND (github->>'pr')::int = $3`, [link.orgId, repoKey, pr, a.host]);
      await this.db.query(`UPDATE runs SET cancel_requested = true WHERE org_id = $1 AND status = 'running' AND ${HOST_SQL} = $4 AND github->>'repoId' = $2 AND (github->>'pr')::int = $3`, [link.orgId, repoKey, pr, a.host]);
    }
    const r = await this.projects.run(link.orgId, link.projectId, {}, { url, untrusted: fork });
    if (!r) return 'ignored: project gone';
    const meta = { repoId: repoKey, sha, url: url ?? null, pr, fork, ...(a.host !== 'github' ? { host: a.host } : {}) };
    await this.db.query(`UPDATE runs SET github = $3 WHERE id = $1 AND org_id = $2`, [r.id, link.orgId, JSON.stringify(meta)]);
    await a.setStatus(link, sha, 'pending', 'TestPilot is checking this change…', this.runUrl(link.orgId, r.id)).catch(() => {});
    return `run ${r.id}`;
  }

  runUrl(orgId: string, runId: string) { return `${this.appUrl}/app/orgs/${orgId}/runs/${runId}`; }

  /** Host this run came from (undefined = not a PR/MR run). */
  async hostOf(runId: string, orgId: string): Promise<Host | undefined> {
    const g = (await this.db.query(`SELECT github FROM runs WHERE id = $1 AND org_id = $2`, [runId, orgId])).rows[0]?.github;
    return g ? ((g.host ?? 'github') as Host) : undefined;
  }

  /** After a run finished: commit status + the PR's single comment. */
  async report(a: Adapter, runId: string, orgId: string) {
    const run = (await this.db.query(`SELECT id, status, verdict, github, (config->>'untrusted')::boolean AS untrusted FROM runs WHERE id = $1 AND org_id = $2`, [runId, orgId])).rows[0];
    if (!run?.github || (run.github.host ?? 'github') !== a.host) return;
    const link = await a.findLink(String(run.github.repoId));
    if (!link || link.orgId !== orgId) return;
    const diffs = (await this.db.query(`SELECT key, kind, status, details FROM run_diffs WHERE run_id = $1 AND org_id = $2 AND status IN ('changed','size-changed','missing','regressed')`, [runId, orgId])).rows;
    const noCompare = run.verdict === 'no-baseline' && run.untrusted;   // nothing was compared: never green
    const done = (run.status === 'passed' || run.status === 'failed') && (run.verdict === 'pass' || run.verdict === 'no-baseline' || run.verdict === 'regressions');
    const state: State = !done ? 'error' : run.verdict === 'regressions' ? 'failure' : noCompare ? 'pending' : 'success';
    const desc = !done ? (run.status === 'cancelled' ? 'The test run was cancelled: nothing was checked' : 'The test run failed to complete') : noCompare ? 'No baseline yet: run the project on a trusted branch first' : run.verdict === 'regressions' ? `${diffs.length} regression(s) to review` : run.verdict === 'no-baseline' ? 'Baseline created' : 'No regressions';
    await a.setStatus(link, run.github.sha, state, desc, this.runUrl(orgId, runId));
    if (!run.github.pr) return;
    const journey = (await this.db.query(`SELECT summary->'journey' AS j FROM runs WHERE id = $1 AND org_id = $2`, [runId, orgId])).rows[0]?.j;
    // Phase 15: up to 3 visual-diff images, only if the project opted in, never for fork PRs (public repos would expose them)
    let images: string[] = [];
    if (this.box && !run.github.fork && (await this.db.query(`SELECT (p.config->>'prScreenshots')::boolean AS on FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = $1 AND r.org_id = $2`, [runId, orgId])).rows[0]?.on) {
      const files = (await this.db.query(`SELECT d.diff_file FROM run_diffs d JOIN run_files f ON f.run_id = d.run_id AND f.name = d.diff_file WHERE d.run_id = $1 AND d.org_id = $2 AND d.diff_file IS NOT NULL AND d.status = 'changed' ORDER BY d.ratio DESC NULLS LAST LIMIT 3`, [runId, orgId])).rows;
      images = files.map(f => signedFileUrl(this.box!, this.appUrl, runId, f.diff_file));
    }
    const body = commentBody(a.safe.bind(a), desc, diffs, !!run.github.fork, this.runUrl(orgId, runId), Array.isArray(journey) ? journey : undefined, images);
    const pr = Number(run.github.pr);
    const existing = await a.commentId(link, pr);
    if (existing) { await a.editComment(link, pr, existing, body); return; }
    await a.postComment(link, pr, body);
  }
}

/** Grouped by engine › device/viewport (first word of a screenshot key); behaviour diffs under "pages & findings". Max 10 lines. */
export function commentBody(safe: (s: string) => string, desc: string, allDiffs: Array<{ key: string; kind: string; status: string; details?: any }>, fork: boolean, runUrl: string, journey?: Array<{ status: string }>, images: string[] = []) {
  const jc = (st: string) => (journey ?? []).filter(x => x?.status === st).length;
  const journeyLine = journey?.length ? `**Test instructions:** ${jc('passed')} of ${journey.length} steps passed${jc('failed') ? `, ${jc('failed')} failed` : ''}${jc('error') ? `, ${jc('error')} couldn't run` : ''}` : '';
  // Phase 7: accessibility is one summary line (counts only: issue text comes from the tested site)
  const a = allDiffs.find(d => d.kind === 'a11y'); const diffs = allDiffs.filter(d => d.kind !== 'a11y');
  const nNew = Array.isArray(a?.details?.newIssues) ? a!.details.newIssues.length : 0;
  const a11yLine = a ? `**Accessibility:** ${nNew} new issue${nNew === 1 ? '' : 's'}` : '';
  const label = (d: { key: string; kind: string }) => { if (d.kind !== 'screenshot') return 'pages & findings'; const w = String(d.key).split(' ')[0]; const i = /^(firefox|webkit):/.test(w) ? w.indexOf(':') : -1; return i > 0 ? `${w.slice(0, i)} › ${w.slice(i + 1)}` : `chromium › ${w}`; };
  const groups = new Map<string, typeof diffs>();
  for (const d of [...diffs].sort((x, y) => label(x).localeCompare(label(y)))) { const g = label(d); groups.set(g, [...(groups.get(g) ?? []), d]); }
  const grouped: string[] = []; let shown = 0;
  for (const [g, ds] of groups) {
    if (shown >= 10) break;
    grouped.push(`**${safe(g)}** (${ds.length})`);
    for (const d of ds.slice(0, 10 - shown)) { grouped.push(`- ${d.status}: ${safe(d.kind === 'screenshot' ? String(d.key).slice(String(d.key).indexOf(' ') + 1) : d.key)}`); shown++; }
  }
  return [`### TestPilot: ${desc}`, '', ...grouped, a11yLine, journeyLine, diffs.length > shown ? `- …and ${diffs.length - shown} more` : '',
    fork ? '_Read-only run without login (this change comes from a fork or an unverified preview)._' : '', images.length ? '<details><summary>Visual changes (highlighted)</summary>\n\n' + images.map((u, i) => `![visual change ${i + 1}](${u})`).join('\n') + '\n</details>' : '', '', `[Review in TestPilot](${runUrl})`].filter((x, i, a) => x !== '' || a[i - 1] !== '').join('\n');
}
