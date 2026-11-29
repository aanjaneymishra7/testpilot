/**
 * Baseline comparison and review (SCOPE-3 steps 1, 4, 5). Runs on the host after a project run finished (never inside
 * the run's container). Baseline images are content-addressed files under <outRoot>/baselines/<project id>/, separate from
 * run folders, so run retention never deletes them.
 *  - First run of a project with no baseline: seeds it (verdict "no-baseline").
 *  - Screenshots: pixel diff per page+viewport; new pages are reported, missing ones are regressions.
 *  - Behaviour: new major/critical findings or pages that disappeared are regressions; fixed findings are "improved".
 *  - Review: accept copies the run's version into the baseline (recorded with who/when); reject records the decision.
 */
import { cleanViewports, enginePrefix, engineSupportsDevices } from './capture.js';
import { resolveDevices } from './devices.js';
import { readFile, writeFile, mkdir, copyFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Db } from '../db/db.js';
import { withTx } from '../db/db.js';
import { diffPngOffThread } from './diff-thread.js';
const RUN_BUDGET_MS = 120_000;   // per run: what's left after this counts as changed (fail closed)
import { UUID } from '../orgs/service.js';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const baseDir = (outRoot: string, projectId: string) => join(outRoot, 'baselines', projectId);
export type Verdict = 'pass' | 'regressions' | 'no-baseline';
interface Shot { key: string; file: string; }

/** Pages and serious findings, normalised so incidental details (numbers, ids, hosts) don't count as changes. */
export function behaviourSnapshot(pages: string[], findings: Array<{ severity: string; type: string; url?: string | null; message: string }>) {
  const path = (u?: string | null) => { try { return u ? new URL(u).pathname : ''; } catch { return String(u ?? ''); } };
  const norm = (m: string) => m.replace(/https?:\/\/[^\s)"']+/g, u => path(u)).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '#').replace(/\d+/g, '#').slice(0, 300);
  return {
    pages: [...new Set(pages.map(p => path(p)))].sort().slice(0, 500),
    findings: [...new Set(findings.filter(f => (f.severity === 'critical' || f.severity === 'major') && f.type !== 'a11y' && f.type !== 'journey').map(f => `${f.severity}|${f.type}|${path(f.url)}|${norm(f.message)}`))].sort().slice(0, 1000),
  };
}

/** Phase 7: accessibility issues, identified by device/engine tag + rule + page (not by element count, which drifts).
 *  "Audit incomplete" counts as an issue: unknown results must never look like a pass. */
export function a11ySnapshot(findings: Array<{ severity: string; type: string; url?: string | null; message: string; evidence?: any }>) {
  const path = (u?: string | null) => { try { return u ? new URL(u).pathname : ''; } catch { return String(u ?? ''); } };
  return [...new Set(findings.filter(f => f.type === 'a11y' && f.severity !== 'info').map(f => {
    const tag = /^\[[^\]]+\] (?=\[)/.exec(f.message)?.[0]?.trim() ?? '';   // "[pixel-8-portrait]" / "[webkit]" before "[rule]"
    const rule = f.evidence?.rule ?? /\[([a-z0-9-]+)\]/.exec(f.message.slice(tag.length))?.[1] ?? 'unknown';
    return `${tag}|${rule}|${path(f.url)}`;
  }))].sort().slice(0, 2000);
}

/** Phase 9: a failed instruction step ALWAYS fails the run (never baselined, never accepted away). */
async function journeyFailed(db: { query: (q: string, p: unknown[]) => Promise<{ rows: any[] }> }, runId: string, orgId: string) {
  return !!(await db.query(`SELECT 1 FROM findings WHERE run_id = $1 AND org_id = $2 AND type = 'journey' AND severity IN ('major', 'critical') AND muted_by IS NULL LIMIT 1`, [runId, orgId])).rows[0];
}

export async function compareWithBaseline(db: Db, outRoot: string, runId: string, orgId: string, projectId: string): Promise<Verdict> {
  const run = (await db.query(`SELECT summary, config FROM runs WHERE id = $1 AND org_id = $2 AND project_id = $3`, [runId, orgId, projectId])).rows[0];
  if (!run) throw new Error('run not found');
  const shots: Shot[] = (run.summary?.visualShots ?? []).filter((s: any) => typeof s?.key === 'string' && /^visual\/[0-9a-f]{24}\.png$/.test(s.file));
  const findings = (await db.query(`SELECT severity, type, url, message, details AS evidence FROM findings WHERE run_id = $1 AND org_id = $2`, [runId, orgId])).rows;
  const a11yOn = !!run.config?.a11y; const a11y = a11yOn ? a11ySnapshot(findings) : [];
  const jf = findings.some((f: any) => f.type === 'journey' && (f.severity === 'major' || f.severity === 'critical'));
  const snap = behaviourSnapshot(run.summary?.pagesVisited ?? [], findings);
  const items = new Map((await db.query(`SELECT key, kind, file, data FROM baseline_items WHERE project_id = $1 AND org_id = $2`, [projectId, orgId])).rows.map(r => [r.key, r]));
  const runDir = join(outRoot, runId); const bdir = baseDir(outRoot, projectId);
  await mkdir(bdir, { recursive: true, mode: 0o700 });

  if (!items.size && run.config?.untrusted) {                         // a fork/preview run never becomes the baseline
    await db.query(`UPDATE runs SET verdict = CASE WHEN $3 THEN 'regressions' ELSE 'no-baseline' END WHERE id = $1 AND org_id = $2`, [runId, orgId, jf]);
    return jf ? 'regressions' : 'no-baseline';
  }
  if (!items.size) {                                                  // first run: becomes the baseline
    await withTx(db, async tx => {
      for (const s of shots) {
        const buf = await readFile(join(runDir, s.file)).catch(() => null); if (!buf) continue;
        const f = `${sha(buf)}.png`; await writeFile(join(bdir, f), buf, { mode: 0o600 });
        await tx.query(`INSERT INTO baseline_items (project_id, org_id, key, kind, file, from_run) VALUES ($1,$2,$3,'screenshot',$4,$5) ON CONFLICT DO NOTHING`, [projectId, orgId, s.key, f, runId]);
      }
      await tx.query(`INSERT INTO baseline_items (project_id, org_id, key, kind, data, from_run) VALUES ($1,$2,'behaviour','behaviour',$3,$4) ON CONFLICT DO NOTHING`, [projectId, orgId, JSON.stringify(snap), runId]);
      if (a11yOn) await tx.query(`INSERT INTO baseline_items (project_id, org_id, key, kind, data, from_run) VALUES ($1,$2,'a11y','a11y',$3,$4) ON CONFLICT DO NOTHING`, [projectId, orgId, JSON.stringify({ issues: a11y }), runId]);
      if (a11yOn) await tx.query(`INSERT INTO run_diffs (run_id, org_id, key, kind, status, details) VALUES ($1,$2,'a11y','a11y','unchanged',$3) ON CONFLICT (run_id, key) DO NOTHING`, [runId, orgId, JSON.stringify({ seeded: true, count: a11y.length, snapshot: { issues: a11y } })]);   // so the trend starts at run 1
      await tx.query(`INSERT INTO baseline_history (project_id, org_id, key, action, run_id) VALUES ($1,$2,'*','seeded',$3)`, [projectId, orgId, runId]);
      await tx.query(`UPDATE runs SET verdict = CASE WHEN $3 THEN 'regressions' ELSE 'no-baseline' END WHERE id = $1 AND org_id = $2`, [runId, orgId, jf]);
    });
    return jf ? 'regressions' : 'no-baseline';
  }

  const diffs: Array<{ key: string; kind: 'screenshot' | 'behaviour' | 'a11y'; status: string; ratio?: number; diffFile?: string; details?: unknown }> = [];
  const seen = new Set<string>();
  let workMs = 0;   // time spent comparing (waiting in the shared queue doesn't count against this run)
  for (const s of shots) {
    seen.add(s.key);
    const b = items.get(s.key);
    if (!b) { diffs.push({ key: s.key, kind: 'screenshot', status: 'new', details: { file: s.file } }); continue; }
    if (workMs > RUN_BUDGET_MS) { diffs.push({ key: s.key, kind: 'screenshot', status: 'changed', details: { file: s.file, baseline: b.file, error: 'not compared: time budget for this run used up' } }); continue; }
    try {
      const cur = await readFile(join(runDir, s.file)); const base = await readFile(join(bdir, b.file));
      const d = await diffPngOffThread(base, cur); workMs += d.workMs ?? 0;
      let diffFile: string | undefined;
      if (d.diffPng) { diffFile = s.file.replace(/\.png$/, '-diff.png'); await writeFile(join(runDir, diffFile), d.diffPng, { mode: 0o600 }); }
      diffs.push({ key: s.key, kind: 'screenshot', status: d.status, ratio: d.ratio, diffFile, details: { file: s.file, baseline: b.file } });
    } catch (e: any) { diffs.push({ key: s.key, kind: 'screenshot', status: 'changed', details: { file: s.file, error: String(e?.message ?? e).slice(0, 200) } }); }
  }
  // Only viewports/devices this run was asked to capture can be "missing": removing a device from the project (or a run
  // without it) must not turn its old baselines into regressions. They stay in the baseline until the device comes back.
  const names = [...cleanViewports(run.config?.visual?.viewports).map(v => v.name)];
  const devNames = (() => { try { return resolveDevices(run.config?.visual?.devices).map(d => d.name); } catch { return []; } })();
  const engines: string[] = ['chromium', ...((run.config?.visual?.engines ?? []) as string[]).filter(e => e === 'firefox' || e === 'webkit')];
  // an engine that was skipped (not enabled on the server) captured nothing: its baselines aren't "missing" either
  // only an engine the gate REFUSED (skipped: true) is exempt; a crashed engine's baselines still count as missing (round 20)
  const ran = engines.filter(e => e === 'chromium' || run.summary?.engineRuns?.[e]?.skipped !== true);
  const targets = new Set<string>(ran.flatMap(e => [...names, ...(engineSupportsDevices(e) ? devNames : [])].map(n => enginePrefix(e) + n)));
  for (const [key, b] of items) if (b.kind === 'screenshot' && !seen.has(key) && targets.has(key.split(' ')[0])) diffs.push({ key, kind: 'screenshot', status: 'missing', details: { baseline: b.file } });
  const bb = items.get('behaviour')?.data ?? { pages: [], findings: [] };
  const newFindings = snap.findings.filter(f => !bb.findings.includes(f)), fixed = bb.findings.filter((f: string) => !snap.findings.includes(f));
  const goneP = bb.pages.filter((p: string) => !snap.pages.includes(p)), newP = snap.pages.filter(p => !bb.pages.includes(p));
  diffs.push({ key: 'behaviour', kind: 'behaviour', status: newFindings.length || goneP.length ? 'regressed' : fixed.length ? 'improved' : 'unchanged',
    details: { newFindings, fixedFindings: fixed, missingPages: goneP, newPages: newP, snapshot: snap } });

  if (a11yOn) {
    const ab = items.get('a11y')?.data as { issues: string[] } | undefined;
    if (!ab && !run.config?.untrusted) {   // checks just turned on: today's issues become the accepted starting point
      await db.query(`INSERT INTO baseline_items (project_id, org_id, key, kind, data, from_run) VALUES ($1,$2,'a11y','a11y',$3,$4) ON CONFLICT DO NOTHING`, [projectId, orgId, JSON.stringify({ issues: a11y }), runId]);
      diffs.push({ key: 'a11y', kind: 'a11y', status: 'unchanged', details: { seeded: true, count: a11y.length, snapshot: { issues: a11y } } });
    } else if (!ab) diffs.push({ key: 'a11y', kind: 'a11y', status: 'new', details: { note: 'no accessibility baseline yet: an untrusted run cannot create it', snapshot: { issues: a11y } } });
    else {
      const newIssues = a11y.filter(x => !ab.issues.includes(x)), fixedIssues = ab.issues.filter(x => !a11y.includes(x));
      diffs.push({ key: 'a11y', kind: 'a11y', status: newIssues.length ? 'regressed' : fixedIssues.length ? 'improved' : 'unchanged', details: { newIssues: newIssues.slice(0, 200), fixedIssues: fixedIssues.slice(0, 200), count: a11y.length, snapshot: { issues: a11y } } });
    }
  }

  const verdict: Verdict = jf || diffs.some(d => ['changed', 'size-changed', 'missing', 'regressed'].includes(d.status)) ? 'regressions' : 'pass';
  await withTx(db, async tx => {
    for (const d of diffs) {
      await tx.query(`INSERT INTO run_diffs (run_id, org_id, key, kind, status, ratio, diff_file, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (run_id, key) DO NOTHING`,
        [runId, orgId, d.key, d.kind, d.status, d.ratio ?? null, d.diffFile ?? null, JSON.stringify(d.details ?? null)]);
      if (d.diffFile) await tx.query(`INSERT INTO run_files (run_id, org_id, name, size, content_type) VALUES ($1,$2,$3,0,'image/png') ON CONFLICT DO NOTHING`, [runId, orgId, d.diffFile]);
    }
    await tx.query(`UPDATE runs SET verdict = $3 WHERE id = $1 AND org_id = $2`, [runId, orgId, verdict]);
  });
  return verdict;
}

const REGRESSION = ['changed', 'size-changed', 'missing', 'regressed', 'new'];
/** Accept or reject one change (any member). Accepting updates the project's baseline for that key. */
export async function decide(db: Db, outRoot: string, orgId: string, runId: string, key: unknown, userId: string, decision: 'accepted' | 'rejected'): Promise<'ok' | 'not_found' | 'nothing_to_decide' | 'untrusted_run'> {
  if (!UUID.test(runId) || typeof key !== 'string' || key.length > 500) return 'not_found';
  const replaced: string[] = [];
  return withTx(db, async tx => {
    const r = (await tx.query(`SELECT d.kind, d.status, d.details, r.project_id, (r.config->>'untrusted')::boolean AS untrusted FROM run_diffs d JOIN runs r ON r.id = d.run_id AND r.org_id = d.org_id
      WHERE d.run_id = $1 AND d.org_id = $2 AND d.key = $3 FOR UPDATE OF d`, [runId, orgId, key])).rows[0];
    if (!r || !r.project_id) return 'not_found';
    await tx.query(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [r.project_id]);   // one baseline change per project at a time (no file deleted while another accept reuses it)
    if (!REGRESSION.includes(r.status) && !((r.kind === 'behaviour' || r.kind === 'a11y') && r.status === 'improved')) return 'nothing_to_decide';
    if (decision === 'accepted' && r.untrusted) return 'untrusted_run';   // fork/preview content can't become the baseline
    if (decision === 'accepted') {
      if (r.kind === 'screenshot' && r.status === 'missing') await tx.query(`DELETE FROM baseline_items WHERE project_id = $1 AND org_id = $2 AND key = $3`, [r.project_id, orgId, key]);
      else if (r.kind === 'screenshot') {
        const file = String(r.details?.file ?? ''); if (!/^visual\/[0-9a-f]{24}\.png$/.test(file)) return 'not_found';
        const buf = await readFile(join(outRoot, runId, file)); const f = `${sha(buf)}.png`;
        const old = (await tx.query(`SELECT file FROM baseline_items WHERE project_id = $1 AND org_id = $2 AND key = $3`, [r.project_id, orgId, key])).rows[0]?.file;
        if (old && old !== f) replaced.push(join(baseDir(outRoot, r.project_id), old));
        await mkdir(baseDir(outRoot, r.project_id), { recursive: true, mode: 0o700 });
        await copyFile(join(outRoot, runId, file), join(baseDir(outRoot, r.project_id), f));
        await tx.query(`INSERT INTO baseline_items (project_id, org_id, key, kind, file, from_run, accepted_by) VALUES ($1,$2,$3,'screenshot',$4,$5,$6)
          ON CONFLICT (project_id, key) DO UPDATE SET file = EXCLUDED.file, from_run = EXCLUDED.from_run, accepted_by = EXCLUDED.accepted_by, accepted_at = now()`, [r.project_id, orgId, key, f, runId, userId]);
      } else if (r.kind === 'a11y') {
        const issues = Array.isArray(r.details?.snapshot?.issues) ? r.details.snapshot.issues.filter((x: unknown) => typeof x === 'string').slice(0, 2000) : [];
        await tx.query(`INSERT INTO baseline_items (project_id, org_id, key, kind, data, from_run, accepted_by) VALUES ($1,$2,'a11y','a11y',$3,$4,$5)
          ON CONFLICT (project_id, key) DO UPDATE SET data = EXCLUDED.data, from_run = EXCLUDED.from_run, accepted_by = EXCLUDED.accepted_by, accepted_at = now()`, [r.project_id, orgId, JSON.stringify({ issues }), runId, userId]);
      } else {
        await tx.query(`UPDATE baseline_items SET data = $4, from_run = $5, accepted_by = $6, accepted_at = now() WHERE project_id = $1 AND org_id = $2 AND key = $3`,
          [r.project_id, orgId, 'behaviour', JSON.stringify(r.details?.snapshot ?? { pages: [], findings: [] }), runId, userId]);
      }
    }
    await tx.query(`UPDATE run_diffs SET decision = $4, decided_by = $5, decided_at = now() WHERE run_id = $1 AND org_id = $2 AND key = $3`, [runId, orgId, key, decision, userId]);
    await tx.query(`INSERT INTO baseline_history (project_id, org_id, key, action, run_id, by_user) VALUES ($1,$2,$3,$4,$5,$6)`, [r.project_id, orgId, key, decision, runId, userId]);
    // Every regression accepted -> the run passes.
    const open = (await tx.query(`SELECT count(*)::int n FROM run_diffs WHERE run_id = $1 AND org_id = $2 AND status IN ('changed','size-changed','missing','regressed') AND decision IS DISTINCT FROM 'accepted'`, [runId, orgId])).rows[0].n;
    await tx.query(`UPDATE runs SET verdict = $3 WHERE id = $1 AND org_id = $2 AND verdict IS NOT NULL`, [runId, orgId, open || await journeyFailed(tx, runId, orgId) ? 'regressions' : 'pass']);
    // old baseline images no longer used by any key of this project are removed (no unbounded growth)
    for (const pth of replaced) { const f = pth.split('/').pop()!; if (!(await tx.query(`SELECT 1 FROM baseline_items WHERE project_id = $1 AND file = $2`, [r.project_id, f])).rows[0]) await rm(pth, { force: true }).catch(() => {}); }
    return 'ok';
  });
}

/** Opens a baseline image of a project (content-addressed name only). */
export function baselinePath(outRoot: string, projectId: string, file: string) {
  if (!UUID.test(projectId) || !/^[0-9a-f]{64}\.png$/.test(file)) return null;
  return join(baseDir(outRoot, projectId), file);
}
