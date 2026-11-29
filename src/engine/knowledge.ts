import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Knowledge files: markdown in ./knowledge/ telling the bot about your app.
 *
 *   ---
 *   url: /login            # glob, e.g. "*", "/admin/(star)", "/users/(star)/edit"
 *   email: admin@acme.test
 *   password: secret
 *   otp: email             # email | sms | totp | none
 *   totpSecret: JBSWY3DPEHPK3PXP
 *   ---
 *   Free text: business rules, hints. Given to the AI planner on matching pages.
 */
export interface Knowledge { url: string; fields: Record<string, string>; notes: string; file: string; }

export function parseKnowledge(src: string, file = ''): Knowledge {
  const m = src.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  const fields: Record<string, string> = {};
  const head = m ? m[1] : '';
  for (const line of head.split('\n')) {
    const kv = line.replace(/\s+#.*$/, '').match(/^\s*([\w-]+)\s*:\s*(.*?)\s*$/);
    if (kv) fields[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return { url: fields.url ?? '*', fields, notes: (m ? m[2] : src).trim(), file };
}

/** Linear-time glob match ("*" = any characters). No regex, so no catastrophic backtracking on hostile patterns. */
export function globMatch(pattern: string, text: string): boolean {
  let p = 0, t = 0, star = -1, mark = 0;
  while (t < text.length) {
    if (p < pattern.length && pattern[p] !== '*' && pattern[p] === text[t]) { p++; t++; }
    else if (p < pattern.length && pattern[p] === '*') { star = p++; mark = t; }
    else if (star >= 0) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

export function urlMatches(pattern: string, url: string): boolean {
  if (pattern === '*') return true;
  let path: string;
  try { path = new URL(url).pathname; } catch { path = url; }
  const variants = [path, path.endsWith('/') ? path.slice(0, -1) : path + '/'];
  return variants.some(v => globMatch(pattern, v)) || globMatch(pattern, url);
}

export function siteMatches(site: string | undefined, url: string): boolean {
  if (!site) return true;
  let host: string; try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return site.split(',').map(x => x.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[:/].*$/, '')).filter(Boolean)
    .some(s => (s.startsWith('*.') ? host === s.slice(2) || host.endsWith(s.slice(1)) : host === s));
}

export class KnowledgeBase {
  constructor(public items: Knowledge[] = []) {}

  static async load(dir = 'knowledge'): Promise<KnowledgeBase> {
    let files: string[] = [];
    try { files = (await readdir(dir)).filter(f => f.endsWith('.md')); } catch { return new KnowledgeBase(); }
    return new KnowledgeBase(await Promise.all(files.map(async f => parseKnowledge(await readFile(join(dir, f), 'utf8'), f))));
  }

  /**
   * Items that apply to `url`. An item with `site:` (e.g. "staging.myapp.com" or "*.myapp.com") only applies to that
   * host, so credentials written for one site can never be typed into another site's /login.
   */
  forUrl(url: string) { return this.items.filter(k => siteMatches(k.fields.site, url) && urlMatches(k.url, url)); }

  /** Merged fields for a URL; specific patterns override `*`. */
  fields(url: string): Record<string, string> {
    const ks = this.forUrl(url).sort((a, b) => (a.url === '*' ? -1 : 0) - (b.url === '*' ? -1 : 0));
    return Object.assign({}, ...ks.map(k => k.fields));
  }

  /** Credentials (email/phone/username/password/totpSecret) ONLY from files that declare a matching `site:`. */
  credentials(url: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const k of this.forUrl(url).filter(k => k.fields.site)) for (const f of ['email', 'phone', 'username', 'password', 'totpSecret']) if (k.fields[f]) out[f] = k.fields[f];
    return out;
  }

  notes(url: string) { return this.forUrl(url).map(k => k.notes).filter(Boolean).join('\n\n'); }
}
