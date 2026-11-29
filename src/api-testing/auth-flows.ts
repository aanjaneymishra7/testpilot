/**
 * Phase 14: API identities that log in by themselves (tested in round 29)
 *   kind 'login':  value = JSON { url, body, tokenPath }      POST url with the JSON body; the token is read at tokenPath ("data.token")
 *   kind 'oauth2': value = JSON { tokenUrl, clientId, clientSecret, scope? }   OAuth2 client-credentials grant
 * The token URL must be on the API's own site (or an approved host); every call goes through the guard (no private
 * addresses, no redirects). The resulting identity is a normal bearer token; passwords, secrets and tokens are added to
 * the client's redaction list so they never appear in evidence or reports.
 */
import { guardedFetch, type GuardOptions } from '../net/guard.js';
import type { Identity } from './client.js';

export class AuthFlowError extends Error {}
const pick = (o: any, path: string) => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);

export async function resolveIdentity(i: Identity, target: string, o: { guard?: GuardOptions; isApprovedHost?: (h: string) => boolean; secrets: (s?: string) => void }): Promise<Identity> {
  if (i.kind !== 'login' && i.kind !== 'oauth2') return i;
  let c: any; try { c = JSON.parse(i.value ?? ''); } catch { throw new AuthFlowError(`identity "${i.name}": settings are not valid JSON`); }
  const where = new URL(String(i.kind === 'login' ? c.url : c.tokenUrl ?? ''), target);
  if (where.protocol !== 'https:' && new URL(target).protocol === 'https:') throw new AuthFlowError(`identity "${i.name}": the token URL must use https`);
  if (where.origin !== new URL(target).origin && !o.isApprovedHost?.(where.hostname)) throw new AuthFlowError(`identity "${i.name}": the token URL must be on ${new URL(target).host} or an approved host`);
  let res: Response;
  if (i.kind === 'login') {
    if (!c.body || typeof c.body !== 'object') throw new AuthFlowError(`identity "${i.name}": "body" must be an object`);
    for (const v of Object.values(c.body)) if (typeof v === 'string') o.secrets(v);
    res = await guardedFetch(where.href, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(c.body), signal: AbortSignal.timeout(15_000) }, o.guard ?? {}, 0, 64 * 1024);
  } else {
    if (typeof c.clientId !== 'string' || typeof c.clientSecret !== 'string') throw new AuthFlowError(`identity "${i.name}": clientId and clientSecret are required`);
    o.secrets(c.clientSecret);
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: c.clientId, client_secret: c.clientSecret, ...(c.scope ? { scope: String(c.scope) } : {}) });
    res = await guardedFetch(where.href, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString(), signal: AbortSignal.timeout(15_000) }, o.guard ?? {}, 0, 64 * 1024);
  }
  if (!res.ok) throw new AuthFlowError(`identity "${i.name}": login answered HTTP ${res.status}`);
  let j: any; try { j = await res.json(); } catch { throw new AuthFlowError(`identity "${i.name}": login did not return JSON`); }
  const token = pick(j, i.kind === 'login' ? String(c.tokenPath || 'token') : 'access_token');
  if (typeof token !== 'string' || token.length < 8 || /[\r\n]/.test(token)) throw new AuthFlowError(`identity "${i.name}": no token found${i.kind === 'login' ? ` at "${c.tokenPath || 'token'}"` : ''}`);
  o.secrets(token);
  return { name: i.name, kind: 'bearer', value: token };
}
