import { writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { RunResult, Finding } from './types.js';

/** Text from the target site is untrusted: escape Markdown/HTML so it can't inject links, images, scripts or break the layout. */
export const md = (s: unknown) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!)).replace(/([\\`*_{}\[\]()#+!|~])/g, '\\$1').replace(/\r?\n/g, ' ');
const fence = (s: string) => s.replace(/~{3,}/g, '~ ~ ~');

const ORDER: Finding['severity'][] = ['critical', 'major', 'minor', 'info'];
const ICON = { critical: '🔴', major: '🟠', minor: '🟡', info: '⚪' };

/** Human-readable bug report (Markdown) with repro steps and evidence links. */
export async function writeReport(r: RunResult, outDir: string): Promise<string> {
  const counts = ORDER.map(s => `${ICON[s]} ${s}: ${r.findings.filter(f => f.severity === s).length}`).join(' · ');
  const L: string[] = [
    `# Test report: ${md(r.pagesVisited[0] ?? '')}`, '',
    `**Status:** ${r.status.toUpperCase()}  `,
    `**Run:** ${r.id}  `,
    `**Started:** ${r.startedAt} · **Finished:** ${r.finishedAt ?? ''}  `,
    `**Coverage:** ${r.pagesVisited.length} pages · ${r.steps.length} actions · ${r.requests.length} network calls  `,
  ];
  if (r.auth) L.push(`**Login:** ${r.auth.loggedIn ? '✅' : '❌'} via ${md(r.auth.method)} OTP as ${md(r.auth.identifier)}`);
  L.push('', `**Findings:** ${counts}`, '');
  const sorted = [...r.findings].sort((a, b) => ORDER.indexOf(a.severity) - ORDER.indexOf(b.severity));
  sorted.forEach((f, i) => {
    L.push(`## ${i + 1}. ${ICON[f.severity]} \\[${f.severity}\\] ${md(f.message)}`, '', `- **Type:** ${md(f.type)}`, `- **Where:** ${md(f.url)}`);
    if ((f as any).locations?.length > 1) L.push(`- **Also at:** ${(f as any).locations.slice(1, 10).map(md).join(', ')}`);
    if (f.repro?.length) L.push('- **Steps to reproduce:**', ...f.repro.map((s, j) => `  ${j + 1}. ${md(s)}`));
    if (f.screenshot) L.push(`- **Screenshot:** ![](${relative(outDir, f.screenshot)})`);
    if (f.evidence) L.push('- **Evidence:**', '~~~~text', fence((typeof f.evidence === 'string' ? f.evidence : JSON.stringify(f.evidence, null, 2)).slice(0, 800)), '~~~~');
    L.push('');
  });
  L.push('## Pages visited', ...r.pagesVisited.map(p => `- ${md(p)}`));
  const file = join(outDir, 'report.md');
  await writeFile(file, L.join('\n'), { mode: 0o600 });
  return file;
}
