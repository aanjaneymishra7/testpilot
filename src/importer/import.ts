/**
 * Phase 10 step 3: import existing tests into TestPilot plans. Static parsing only: NOTHING from the file is executed.
 *  - Playwright / Cypress (.ts/.js): goto/visit, click, fill/type, selectOption/select, expect/should → steps; test()/it() blocks → tests.
 *  - Gherkin (.feature): Scenario → test; Given/When/Then/And lines matched by patterns.
 *  - CSV / Excel (.csv/.xlsx): columns Test, Step, Expected.
 * Lines that can't be converted are listed with their line numbers. Every resulting plan is vetted again when a run is created.
 */
import { inflateRawSync } from 'node:zlib';

export const IMPORT_LIMITS = { lineChars: 2000, cells: 50, bytes: 2 * 1024 * 1024, tests: 20, steps: 50, skipped: 200, xlsxEntry: 8 * 1024 * 1024, xlsxEntries: 400, text: 200 };
type Step = { action: 'goto' | 'click' | 'type' | 'select' | 'check' | 'wait'; url?: string; target?: string; value?: string; expect?: string };
export interface Imported { tests: Array<{ name: string; plan: Step[] }>; skipped: Array<{ line: number; text: string; reason: string }>; format: string }
export class ImportError extends Error {}

const clip = (s: string, n = IMPORT_LIMITS.text) => s.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);
const q = (s: string) => `"${clip(s, 120).replace(/"/g, "'")}"`;
/** A CSS selector becomes plain words the step finder can match against id/name/text ("#login-btn" → "login btn"). */
const fromCss = (sel: string) => { const w = sel.replace(/\[(?:name|id|data-[\w-]+|aria-label)\s*=\s*["']?([^"'\]]+)["']?\]/g, ' $1 ').replace(/[#.>:+~*()[\]="'^$|]/g, ' ').replace(/\b(button|input|a|div|span|form|nth-child|first|last)\b/g, ' ').replace(/\s+/g, ' ').trim(); return w ? `the ${clip(w, 80)} element` : ''; };
const str = String.raw`(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\x60((?:[^\x60\\$]|\\.)*)\x60)`;   // '..' ".." `..` (no ${})
const S = (m: RegExpExecArray, i: number) => (m[i] ?? m[i + 1] ?? m[i + 2] ?? '').replace(/\\(.)/g, '$1');

class Builder {
  out: Imported;
  private cur: { name: string; plan: Step[] } | undefined;
  constructor(format: string) { this.out = { tests: [], skipped: [], format }; }
  test(name: string) { if (this.out.tests.length >= IMPORT_LIMITS.tests) { this.cur = undefined; return; } this.cur = { name: clip(name, 80) || `Imported test ${this.out.tests.length + 1}`, plan: [] }; this.out.tests.push(this.cur); }
  step(s: Step, line: number, text: string) {
    if (!this.cur) this.test('Imported test');
    if (!this.cur) return this.skip(line, text, `at most ${IMPORT_LIMITS.tests} tests per import`);
    if (this.cur.plan.length >= IMPORT_LIMITS.steps) return this.skip(line, text, `at most ${IMPORT_LIMITS.steps} steps per test`);
    this.cur.plan.push(s);
  }
  skip(line: number, text: string, reason: string) { if (this.out.skipped.length < IMPORT_LIMITS.skipped) this.out.skipped.push({ line, text: clip(text, 160), reason }); }
  done() { this.out.tests = this.out.tests.filter(t => t.plan.length); return this.out; }
}

// ---------------- Playwright / Cypress ----------------
export function importScript(src: string): Imported {
  const cy = /\bcy\.\w+\(/.test(src); const b = new Builder(cy ? 'cypress' : 'playwright');
  const lines = src.split(/\r?\n/);
  const re = (p: string) => new RegExp(p);
  const TEST = re(String.raw`^\s*(?:test|it|scenario)(?:\.only|\.skip)?\(\s*${str}`);
  // locator → target words
  const loc = (expr: string): string | undefined => {
    let m: RegExpExecArray | null;
    if ((m = re(String.raw`getByRole\(\s*${str}\s*,\s*\{[^}]*name\s*:\s*${str}`).exec(expr))) return `the ${q(S(m, 4))} ${S(m, 1) === 'link' ? 'link' : S(m, 1) === 'textbox' ? 'field' : 'button'}`;
    if ((m = re(String.raw`getBy(Label|Placeholder)\(\s*${str}`).exec(expr))) return `the ${q(S(m, 2))} field`;
    if ((m = re(String.raw`getBy(?:Text|Title|AltText)\(\s*${str}`).exec(expr))) return `the ${q(S(m, 1))} element`;
    if ((m = re(String.raw`getByTestId\(\s*${str}`).exec(expr))) return fromCss(S(m, 1));
    if ((m = re(String.raw`cy\.contains\(\s*(?:${str}\s*,\s*)?${str}`).exec(expr))) return `the ${q(S(m, 4))} element`;
    if ((m = re(String.raw`(?:locator|cy\.get|page\.(?:click|fill|check|selectOption|type|press|hover))\(\s*${str}`).exec(expr))) { const sel = S(m, 1); const tm = /^text\s*=\s*(.+)$/.exec(sel) ?? /:has-text\(["'](.+?)["']\)/.exec(sel); return tm ? `the ${q(tm[1])} element` : fromCss(sel); }
    return undefined;
  };
  lines.forEach((raw, i) => {
    const n = i + 1, line = raw.trim(); if (!line || line.startsWith('//') || line.startsWith('*') || line.startsWith('import ') || /^[})\];,]+$/.test(line)) return;
    if (line.length > IMPORT_LIMITS.lineChars) return b.skip(n, line, `line longer than ${IMPORT_LIMITS.lineChars} characters`);
    let m: RegExpExecArray | null;
    if ((m = TEST.exec(line))) { b.test(S(m, 1)); return; }
    if (/^\s*(describe|beforeEach|afterEach|before|after|test\.describe)\b|^\s*(const|let|var)\s+\w+\s*=\s*require\(/.test(raw)) return;
    if ((m = re(String.raw`(?:page\.goto|cy\.visit)\(\s*${str}`).exec(line))) return b.step({ action: 'goto', url: clip(S(m, 1), 2000) }, n, line);
    if ((m = re(String.raw`expect\(\s*page\s*\)\.(?:not\.)?toHaveURL\(\s*(?:${str}|\/((?:\\.|[^/\\\n])+)\/\w*)`).exec(line)) || (m = re(String.raw`cy\.url\(\)\.should\(\s*['"](?:include|contain|eq)['"]\s*,\s*${str}`).exec(line))) {
      if (/\.not\./.test(line)) return b.skip(n, line, 'negative checks are not supported');
      const v = S(m, 1) || (m[4] ?? '').replace(/\\\//g, '/').replace(/[\\^$.*+?()[\]{}|]/g, ''); return v ? b.step({ action: 'check', expect: `the address contains ${q(v)}` }, n, line) : b.skip(n, line, 'unsupported URL check');
    }
    if ((m = re(String.raw`expect\(\s*page\s*\)\.toHaveTitle\(\s*${str}`).exec(line))) return b.skip(n, line, 'title checks are not supported');
    // expect(locator).toBeVisible() / toHaveText('x') / toContainText('x');  cy.contains('x').should('be.visible')
    if (/expect\(|\.should\(/.test(line)) {
      if (/\.not\.|should\(\s*['"]not\./.test(line)) return b.skip(n, line, 'negative checks are not supported');
      const t = re(String.raw`(?:toHaveText|toContainText|have\.text|contain(?:\.text)?|include\.text)['"]?\s*[,(]\s*${str}`).exec(line);
      if (t) return b.step({ action: 'check', expect: `the page shows ${q(S(t, 1))}` }, n, line);
      // cy.contains('h1', 'Log in'): the second value is the text, the first only narrows where to look (SCOPE-20)
      const cc = re(String.raw`cy\.contains\(\s*(?:${str}\s*,\s*)?${str}`).exec(line);
      if (cc) return b.step({ action: 'check', expect: `the page shows ${q(S(cc, 4))}` }, n, line);
      const g = re(String.raw`(?:getByText\(|getByRole\([^)]*name\s*:)\s*${str}`).exec(line) ?? re(String.raw`text\s*=\s*([^'"\n]{1,200})['"]`).exec(line);
      if (g) return b.step({ action: 'check', expect: `the page shows ${q(S(g, 1) || g[1])}` }, n, line);
      return b.skip(n, line, 'this check has no text TestPilot can look for');
    }
    const target = loc(line);
    if ((m = re(String.raw`\.(?:fill|type|pressSequentially)\(\s*(?:${str}\s*,\s*)?${str}`).exec(line)) && target) {
      const v = S(m, 4) || S(m, 1); return b.step({ action: 'type', target, value: /password/i.test(line) && !/\{\{/.test(v) ? '{{password}}' : clip(v, 500) }, n, line);
    }
    if ((m = re(String.raw`\.(?:selectOption|select)\(\s*(?:${str}\s*,\s*)?(?:\{\s*label\s*:\s*)?${str}`).exec(line)) && target) return b.step({ action: 'select', target, value: clip(S(m, 4) || S(m, 1), 100) }, n, line);
    if (/\.(click|dblclick|check|tap)\(|page\.click\(/.test(line) && target) return b.step({ action: 'click', target }, n, line);
    if (/waitFor(Timeout|LoadState|Selector)|cy\.wait\(|\.press\(|\.hover\(|screenshot|console\.|await\s+\w+\s*;$/.test(line)) return b.skip(n, line, 'not needed: TestPilot waits for pages itself, or this has no TestPilot step');
    if (/\b(page|cy)\./.test(line)) b.skip(n, line, 'TestPilot could not turn this into a step');
  });
  return b.done();
}

// ---------------- Gherkin ----------------
const PHRASES: Array<[RegExp, (m: RegExpExecArray) => Step]> = [
  [/^(?:i\s+)?(?:am on|go to|visit|open|navigate to)\s+(?:the\s+)?(?:page\s+)?"([^"]+)"/i, m => ({ action: 'goto', url: m[1] })],
  [/^(?:i\s+)?(?:fill in|fill|enter|type)\s+"([^"]*)"\s+(?:in|into)\s+(?:the\s+)?"([^"]+)"/i, m => ({ action: 'type', target: `the ${q(m[2])} field`, value: m[1] })],
  [/^(?:i\s+)?(?:fill in|fill)\s+(?:the\s+)?"([^"]+)"\s+with\s+"([^"]*)"/i, m => ({ action: 'type', target: `the ${q(m[1])} field`, value: m[2] })],
  [/^(?:i\s+)?(?:select|choose)\s+"([^"]+)"\s+(?:from|in)\s+(?:the\s+)?"([^"]+)"/i, m => ({ action: 'select', target: `the ${q(m[2])} field`, value: m[1] })],
  [/^(?:i\s+)?(?:click|press|tap|follow)\s+(?:on\s+)?(?:the\s+)?"([^"]+)"(?:\s+(button|link))?/i, m => ({ action: 'click', target: `the ${q(m[1])} ${m[2] ?? 'element'}` })],
  [/^(?:i\s+)?should see\s+"([^"]+)"/i, m => ({ action: 'check', expect: `the page shows ${q(m[1])}` })],
  [/^(?:the\s+)?(?:url|address|page address)\s+should\s+(?:contain|include|be)\s+"([^"]+)"/i, m => ({ action: 'check', expect: `the address contains ${q(m[1])}` })],
  [/^(?:i\s+)?wait (?:for|until i see)\s+"([^"]+)"/i, m => ({ action: 'wait', expect: `the page shows ${q(m[1])}` })],
];
function phrase(text: string): Step | undefined {
  const t = text.replace(/^(given|when|then|and|but|\*)\s+/i, '').trim();
  for (const [re, f] of PHRASES) { const m = re.exec(t); if (m) { const s = f(m); if (s.action === 'type' && /password/i.test(s.target ?? '')) s.value = '{{password}}'; return s; } }
  return undefined;
}
export function importGherkin(src: string): Imported {
  const b = new Builder('gherkin'); let background: Step[] = []; let inBg = false;
  src.split(/\r?\n/).forEach((raw, i) => {
    const n = i + 1, line = raw.trim().slice(0, IMPORT_LIMITS.lineChars); if (!line || line.startsWith('#') || line.startsWith('@') || /^(feature|rule|examples)\s*:/i.test(line) || line.startsWith('|') || line.startsWith('"""')) return;
    let m: RegExpExecArray | null;
    if (/^background\s*:/i.test(line)) { inBg = true; return; }
    if ((m = /^scenario(?: outline)?\s*:\s*(.*)$/i.exec(line))) { inBg = false; b.test(m[1]); for (const s of background) b.step({ ...s }, n, line); return; }
    if (!/^(given|when|then|and|but|\*)\s/i.test(line)) return;
    const s = phrase(line);
    if (!s) return b.skip(n, line, 'no matching pattern (e.g. I go to "/path", I click "Login", I fill in "Email" with "x", I should see "Welcome")');
    if (inBg) background.push(s); else b.step(s, n, line);
  });
  return b.done();
}

// ---------------- CSV / Excel ----------------
export function parseCsv(src: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false;
  const sep = (src.split('\n')[0].match(/;/g)?.length ?? 0) > (src.split('\n')[0].match(/,/g)?.length ?? 0) ? ';' : ',';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) { if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c; continue; }
    if (c === '"' && cell === '') quoted = true; else if (c === sep) { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (c !== '\r') cell += c;
    if (rows.length > 5000) break;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
export function importTable(rows: string[][], format = 'csv'): Imported {
  const b = new Builder(format);
  const head = (rows[0] ?? []).map(h => h.trim().toLowerCase());
  const col = (...names: string[]) => head.findIndex(h => names.some(n => h === n || h.startsWith(n)));
  const ti = col('test', 'test case', 'scenario', 'name', 'title'), si = col('step', 'action', 'steps'), ei = col('expected', 'expected result', 'result');
  if (si < 0) throw new ImportError('The sheet needs a "Step" column (and optionally "Test" and "Expected").');
  let last = '';
  rows.slice(1).forEach((r, i) => {
    const n = i + 2; const cell = (k: number) => (k >= 0 ? r[k] ?? '' : '').trim().slice(0, IMPORT_LIMITS.lineChars);
    const name = cell(ti); const step = cell(si); const exp = cell(ei);
    if (!name && !step && !exp) return;
    if (name && name !== last) { b.test(name); last = name; }
    if (step) {
      const quotedOnly = /"[^"]+"/.test(step) ? step : step.replace(/^(click|press|tap)\s+(?:on\s+)?(?:the\s+)?(.+?)(?:\s+(button|link))?$/i, '$1 "$2" $3').replace(/^(go to|open|visit|navigate to)\s+(\S+)$/i, '$1 "$2"');
      const s = phrase(quotedOnly);
      if (s) b.step(s, n, step); else b.skip(n, step, 'no matching pattern (e.g. Go to /cart, Click Login, Fill in "Email" with "x")');
    }
    if (exp) b.step({ action: 'check', expect: `the page shows ${q(exp.replace(/^(?:i\s+)?(?:should\s+)?see\s+/i, '').replace(/^"|"$/g, ''))}` }, n, exp);
  });
  return b.done();
}

/** Linear scan for <tag ...>body</tag> (or <tag/>): one forward pass with indexOf; stops at the first unclosed tag. */
function elements(xml: string, tag: string, max: number): Array<{ attrs: string; body: string }> {
  const out: Array<{ attrs: string; body: string }> = []; const open = '<' + tag, close = '</' + tag + '>'; let p = 0;
  while (out.length < max) {
    let i = xml.indexOf(open, p); if (i < 0) break;
    const nx = xml.charCodeAt(i + open.length); if (nx !== 62 && nx !== 32 && nx !== 47 && nx !== 9 && nx !== 10 && nx !== 13) { p = i + open.length; continue; }   // <cols> is not <c>
    const gt = xml.indexOf('>', i); if (gt < 0) break;
    const attrs = xml.slice(i + open.length, xml[gt - 1] === '/' ? gt - 1 : gt);
    if (xml[gt - 1] === '/') { out.push({ attrs, body: '' }); p = gt + 1; continue; }
    const end = xml.indexOf(close, gt); if (end < 0) break;
    out.push({ attrs, body: xml.slice(gt + 1, end) }); p = end + close.length;
  }
  return out;
}

/** Minimal .xlsx reader: first worksheet + shared strings. Bounded (entry count/size) so zip bombs are refused. */
export function readXlsx(buf: Buffer): string[][] {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new ImportError('Not an Excel (.xlsx) file.');
  const count = buf.readUInt16LE(eocd + 10), cdOff = buf.readUInt32LE(eocd + 16);
  if (count > IMPORT_LIMITS.xlsxEntries) throw new ImportError('The Excel file has too many parts.');
  const files = new Map<string, Buffer>(); let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ImportError('The Excel file is damaged.');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24), nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), lho = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8'); p += 46 + nlen + xlen + clen;
    if (!/^xl\/(sharedStrings\.xml|worksheets\/sheet1\.xml)$/.test(name)) continue;
    if (usize > IMPORT_LIMITS.xlsxEntry) throw new ImportError('The Excel sheet is too large.');
    if (lho + 30 > buf.length) throw new ImportError('The Excel file is damaged.');
    const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28); const data = buf.subarray(start, start + csize);
    const out = method === 0 ? data : method === 8 ? inflateRawSync(data, { maxOutputLength: IMPORT_LIMITS.xlsxEntry }) : null;
    if (!out) throw new ImportError('Unsupported compression in the Excel file.');
    files.set(name, out);
  }
  const sheet = files.get('xl/worksheets/sheet1.xml')?.toString('utf8'); if (!sheet) throw new ImportError('No worksheet found in the Excel file.');
  // numeric references (&#10; &#8377; &#x2013;) before &amp;, so "&amp;#65;" stays the literal text "&#65;" (SCOPE-20)
  const num = (m: string, n: number) => n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : m;
  const unx = (s: string) => s.replace(/<[^>]+>/g, '').replace(/&#x([0-9a-f]{1,6});/gi, (m, h) => num(m, parseInt(h, 16))).replace(/&#([0-9]{1,7});/g, (m, d) => num(m, Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  const shared = elements(files.get('xl/sharedStrings.xml')?.toString('utf8') ?? '', 'si', 100_000).map(x => unx(elements(x.body, 't', 1000).map(t => t.body).join('').slice(0, 10_000)));
  const rows: string[][] = [];
  for (const row of elements(sheet, 'row', 5001)) {
    const r: string[] = [];
    for (const c of elements(row.body, 'c', 200)) {
      const ref = /\br="([A-Z]{1,3})\d+"/.exec(c.attrs)?.[1] ?? ''; const ci = ref ? [...ref].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1 : r.length;
      const type = /\bt="(\w{1,20})"/.exec(c.attrs)?.[1]; const v = elements(c.body, 'v', 1)[0]?.body ?? '';
      const val = type === 's' ? shared[Number(v)] ?? '' : type === 'inlineStr' ? unx(elements(c.body, 't', 100).map(t => t.body).join('')) : unx(v);
      if (ci >= 0 && ci < IMPORT_LIMITS.cells) r[ci] = val.slice(0, IMPORT_LIMITS.lineChars);
    }
    rows.push(Array.from(r, x => x ?? '')); if (rows.length > 5000) break;
  }
  return rows;
}

/** Picks the importer from the file name (and content). */
export function importFile(filename: string, content: Buffer): Imported {
  if (content.length > IMPORT_LIMITS.bytes) throw new ImportError('The file is too large (2 MB at most).');
  const ext = (/\.([a-z]+)$/i.exec(filename)?.[1] ?? '').toLowerCase();
  if (ext === 'xlsx') return importTable(readXlsx(content), 'excel');
  const text = content.toString('utf8');
  if (/\u0000/.test(text)) throw new ImportError('This does not look like a text file.');
  if (ext === 'feature' || /^\s*(feature|scenario)\s*:/im.test(text) && !/\b(page|cy)\./.test(text)) return importGherkin(text);
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt' && /,|;/.test(text.split('\n')[0])) return importTable(parseCsv(ext === 'tsv' ? text.replace(/\t/g, ',') : text), 'csv');
  if (['ts', 'js', 'mjs', 'cjs', 'tsx', 'jsx'].includes(ext) || /\b(page\.goto|cy\.visit)\(/.test(text)) return importScript(text);
  throw new ImportError('Unsupported file. Import Playwright or Cypress tests (.ts/.js), Gherkin (.feature), CSV or Excel (.xlsx).');
}
