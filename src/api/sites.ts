/**
 * Which sites each tenant may run ACTIVE tests against (see SCOPE.md, section 3).
 *
 * TESTPILOT_TENANT_SITES="acme=staging.acme.com|*.acme.dev,globex=qa.globex.io"
 *   - exact host:    staging.acme.com   matches only that host
 *   - subdomains:    *.acme.dev         matches a.acme.dev, x.y.acme.dev, but NOT acme.dev itself (list it separately)
 * Ports are ignored (approval is per host). Read-only crawling needs no approval.
 * Phase 1 stand-in for self-service domain verification (DNS TXT / file on the site), which replaces this list later.
 */
export const ACTIVE_FEATURES = ['aggressive', 'apiFuzz', 'formValidation', 'insecureTls'] as const;

export type TenantSites = Map<string, string[]>;

const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function normHost(h: string) { return h.trim().toLowerCase().replace(/\.$/, ''); }

export function parseTenantSites(raw: string, knownTenants: Set<string>): TenantSites {
  const out: TenantSites = new Map();
  for (const entry of raw.split(',').map(x => x.trim()).filter(Boolean)) {
    const m = entry.match(/^([a-z0-9][a-z0-9_-]{0,40})=(.+)$/i);
    if (!m) throw new Error(`TESTPILOT_TENANT_SITES entry "${entry}" must look like tenant=host|*.domain`);
    const [, tenant, list] = m;
    if (!knownTenants.has(tenant)) throw new Error(`TESTPILOT_TENANT_SITES names unknown tenant "${tenant}" (not in TESTPILOT_API_KEYS)`);
    const hosts = list.split('|').map(normHost).filter(Boolean);
    for (const h of hosts) {
      // "*" or "*.com" would approve the whole internet / a whole TLD: refuse.
      if (!HOST.test(h) || (h.startsWith('*.') && !h.slice(2).includes('.'))) throw new Error(`TESTPILOT_TENANT_SITES: "${h}" for tenant ${tenant} is not a host or *.domain`);
    }
    out.set(tenant, [...(out.get(tenant) ?? []), ...hosts]);
  }
  return out;
}

/** Is this URL's host approved for the tenant? Never throws. */
export function siteApproved(sites: TenantSites, tenant: string, url: string): boolean {
  let host: string;
  try { host = normHost(new URL(url).hostname); } catch { return false; }
  if (!host) return false;
  return (sites.get(tenant) ?? []).some(p => p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p);
}
