/** Phase 5 step 3: what breaks on ONE engine only. Compares the main (Chromium) crawl with each other engine's crawl.
 *  Only checks both crawls run are compared (form tests / API checks are Chromium-only by design). */
import type { Finding, RunResult } from './types.js';
import { engineSupportsDevices } from '../visual/capture.js';

const COMPARABLE = new Set<Finding['type']>(['console-error', 'http-error', 'page-crash', 'broken-link', 'mobile', 'a11y']);
/** Findings from a device page ("[pixel-8-portrait] …", "[webkit:ipad-landscape] …"): Firefox never produces them. */
const DEVICE_TAG = /^\[(?:(?:firefox|webkit):)?[a-z0-9-]+-(?:portrait|landscape)\] /;
const ENGINE_TAG = /^\[(?:(?:firefox|webkit):)?([a-z0-9-]+)\] /;   // "[webkit:pixel-8-portrait] " → "[pixel-8-portrait] "
const path = (u: string) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return u; } };
/** Same problem on two engines = same type + page + message (engine tag removed, numbers/quotes engine-specific wording kept). */
export const sig = (f: Finding) => `${f.type}|${path(f.url)}|${f.message.replace(/^\[(?:firefox|webkit)\] /, '').replace(ENGINE_TAG, '[$1] ')}`;
const comparable = (f: Finding) => COMPARABLE.has(f.type) && f.severity !== 'info';
const MAX = 50;

export function crossEngineFindings(main: Pick<RunResult, 'findings' | 'pagesVisited'>, engineRuns: RunResult['engineRuns']): Finding[] {
  const out: Finding[] = [];
  const mainSigs = new Set(main.findings.filter(comparable).map(sig));
  const mainPages = new Set(main.pagesVisited.map(path));
  for (const [engine, er] of Object.entries(engineRuns ?? {})) {
    if (er.error) continue;   // engine didn't run: nothing to compare
    const engPages = new Set(er.pagesVisited.map(path));
    const noMobile = !engineSupportsDevices(engine);   // Firefox runs no device checks: Chromium's aren't "chromium only"
    const both = (f: Finding) => mainPages.has(path(f.url)) && engPages.has(path(f.url)) && !(noMobile && (f.type === 'mobile' || DEVICE_TAG.test(f.message)));   // only pages BOTH crawls opened
    const engSigs = new Set(er.findings.filter(comparable).map(sig));
    const tag = (f: Finding, only: string): Finding => ({ ...f, message: `[${only} only] ${f.message}`, evidence: { ...(f.evidence && typeof f.evidence === 'object' ? f.evidence as object : {}), engine: only, comparedWith: only === 'chromium' ? engine : 'chromium' } });
    let n = 0;
    for (const f of er.findings) if (n < MAX && comparable(f) && both(f) && !mainSigs.has(sig(f))) { out.push(tag(f, engine)); n++; }
    for (const f of main.findings) if (n < MAX && comparable(f) && both(f) && !engSigs.has(sig(f))) { out.push(tag(f, 'chromium')); n++; }
    const unreached = [...mainPages].filter(p => !engPages.has(p));
    if (unreached.length) out.push({ type: 'broken-link', severity: 'minor', url: main.pagesVisited[0] ?? '', message: `[${engine}] ${unreached.length} page(s) Chromium reached were not reached on ${engine}.`, evidence: { pages: unreached.slice(0, 20), engine } });
  }
  return out;
}
