import type { CapturedRequest, Finding } from './types.js';
import { guardedFetch, isAppUrl, type GuardOptions } from '../net/guard.js';
import { urlLooksDangerous } from './safety.js';

/**
 * API manipulation testing from captured traffic:
 *  - auth stripping (does the endpoint work without cookies/tokens?)
 *  - IDOR (change numeric IDs in the path)
 *  - invalid payloads (type confusion, oversized strings) -> 5xx means unhandled input
 *  - method tampering
 *  - missing security headers
 * Only replays GET/POST captured from the target origin. Run against staging, never production.
 */
export async function fuzzApis(requests: CapturedRequest[], origin: string, guard: GuardOptions = {}, extraOrigins: string[] = [], aggressive = false): Promise<Finding[]> {
  const send = (m: string, u: string, h: Record<string, string>, b?: string) => sendRaw(m, u, h, b, guard);
  const findings: Finding[] = [];
  const apis = dedupe(requests.filter(r => isAppUrl(r.url, origin, extraOrigins) && r.status && r.status < 400 && r.responseHeaders?.['content-type']?.includes('json')));

  // Safe by default: only re-send READ requests (GET/HEAD). Writes (POST/PUT/PATCH/DELETE) can change real data,
  // so auth-stripping, payload mutation and mass-assignment on them need --aggressive (staging only).
  const writes = apis.filter(r => !['GET', 'HEAD'].includes(r.method));
  if (writes.length && !aggressive) findings.push({ type: 'api-security', severity: 'info', url: origin, message: `${writes.length} write endpoint(s) not fuzzed (could change real data): ${[...new Set(writes.map(w => `${w.method} ${new URL(w.url).pathname}`))].slice(0, 5).join(', ')}. Re-run with --aggressive against staging to include them.` });
  // Safe mode: only read requests, and never one whose URL/headers look like a write (GET /messages/7/delete, ?_method=DELETE).
  const looksWrite = apis.filter(x => ['GET', 'HEAD'].includes(x.method) && urlLooksDangerous(x.url, x.headers));
  if (looksWrite.length && !aggressive) findings.push({ type: 'api-security', severity: 'info', url: origin, message: `${looksWrite.length} GET endpoint(s) look like writes and were not replayed: ${[...new Set(looksWrite.map(w => new URL(w.url).pathname))].slice(0, 5).join(', ')}.` });
  for (const r of aggressive ? apis : apis.filter(x => ['GET', 'HEAD'].includes(x.method) && !urlLooksDangerous(x.url, x.headers))) {
    const authHeaders = ['cookie', 'authorization'].filter(h => r.headers[h]);
    if (authHeaders.length) {
      const h = { ...r.headers }; authHeaders.forEach(k => delete h[k]);
      const res = await send(r.method, r.url, h, r.postData);
      if (res && res.status < 300) findings.push({ type: 'api-security', severity: 'critical', url: r.url, message: `${r.method} succeeds without auth (${authHeaders.join(', ')} removed)` });
    }

    // IDOR probe = a request for a record the app never asked for (id+1). Could act on someone else's data: --aggressive only.
    const idMatch = aggressive ? new URL(r.url).pathname.match(/\/(\d+)(\/|$)/) : null;
    if (idMatch) {
      const other = r.url.replace(`/${idMatch[1]}`, `/${Number(idMatch[1]) + 1}`);
      const res = await send(r.method, other, r.headers, r.postData);
      if (res && res.status < 300) findings.push({ type: 'api-security', severity: 'major', url: other, message: `Possible IDOR: neighbouring ID ${Number(idMatch[1]) + 1} is accessible. Verify it belongs to another user.` });
    }

    if (r.postData && isJson(r.postData)) {
      const body = JSON.parse(r.postData);
      for (const [label, mutated] of mutations(body)) {
        const res = await send(r.method, r.url, r.headers, JSON.stringify(mutated));
        if (!res && !(await send('GET', origin, {}))) {
          findings.push({ type: 'api-security', severity: 'critical', url: r.url, message: `Service went down after payload (${label}): possible DoS`, evidence: mutated });
          return findings; // target is dead; stop fuzzing
        }
        if (res && res.status >= 500) findings.push({ type: 'api-validation', severity: 'major', url: r.url, message: `Unhandled input (${label}) -> ${res.status}`, evidence: mutated });
      }
    }

    const hdrs = r.responseHeaders ?? {};
    const missing = ['x-content-type-options', 'strict-transport-security'].filter(h => !hdrs[h] && !(h === 'strict-transport-security' && r.url.startsWith('http:')));
    if (missing.length) findings.push({ type: 'api-security', severity: 'minor', url: r.url, message: `Missing headers: ${missing.join(', ')}` });
  }
  return findings;
}

function* mutations(body: Record<string, unknown>): Generator<[string, unknown]> {
  for (const k of Object.keys(body)) {
    yield [`${k}=null`, { ...body, [k]: null }];
    yield [`${k}=huge string`, { ...body, [k]: 'A'.repeat(10000) }];
    yield [`${k}=object`, { ...body, [k]: { $gt: '' } }];
    yield [`${k}=-1`, { ...body, [k]: -1 }];
  }
  yield ['mass-assignment role=admin', { ...body, role: 'admin', isAdmin: true }];
}

function dedupe(rs: CapturedRequest[]) {
  const m = new Map<string, CapturedRequest>();
  for (const r of rs) m.set(`${r.method} ${r.url.split('?')[0]}`, r);
  return [...m.values()];
}
const isJson = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };

async function sendRaw(method: string, url: string, headers: Record<string, string>, body: string | undefined, guard: GuardOptions) {
  const h = Object.fromEntries(Object.entries(headers).filter(([k]) => !k.startsWith(':') && !['content-length', 'host'].includes(k)));
  try { return await guardedFetch(url, { method, headers: h, body: method === 'GET' ? undefined : body, signal: AbortSignal.timeout(10000) }, guard, 0); }
  catch { return null; }
}
