/**
 * Dashboard: every page is the same small HTML shell + /static/app.js, which renders with DOM calls and textContent only
 * (no innerHTML anywhere), under a strict Content-Security-Policy: scripts only from our origin, no inline script,
 * no framing. Customer-controlled text (page titles, findings, org names, URLs) can never become markup or script.
 */
import type { FastifyInstance } from 'fastify';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const STATIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'static');
const JS = 'text/javascript; charset=utf-8', FONT = 'font/woff2';
const STATIC: Record<string, string> = { 'app.js': JS, 'app.css': 'text/css; charset=utf-8', 'theme.js': JS, 'icons.js': JS,
  'font-display.woff2': FONT, 'font-sans-400.woff2': FONT, 'font-sans-500.woff2': FONT, 'font-sans-600.woff2': FONT, 'font-mono-400.woff2': FONT, 'font-mono-500.woff2': FONT, 'favicon.svg': 'image/svg+xml' };
export const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const PAGES = ['/login', '/signup', '/forgot-password', '/reset-password', '/verify-email', '/accept-invite',
  '/app', '/app/orgs/:orgId', '/app/orgs/:orgId/runs/:runId', '/app/orgs/:orgId/members', '/app/orgs/:orgId/keys', '/app/orgs/:orgId/domains', '/app/orgs/:orgId/api', '/app/orgs/:orgId/projects', '/app/orgs/:orgId/projects/:projectId', '/app/orgs/:orgId/plan',
  '/app/account', '/app/admin', '/app/admin/audit', '/app/admin/users/:userId', '/app/admin/orgs/:orgId'];   // SCOPE-12 (the shell is static; the admin data API itself is 404 for non-admins)

const shell = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TestPilot</title><meta name="color-scheme" content="light dark"><link rel="icon" href="/static/favicon.svg" type="image/svg+xml">
<script src="/static/theme.js"></script>
<link rel="preload" href="/static/font-display.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/static/app.css"></head>
<body class="booting"><a class="skip" href="#app">Skip to content</a>
<div class="shell"><aside class="side" id="side" aria-label="Main navigation"></aside>
<div class="col"><header class="top" id="top"><button type="button" class="icon-btn menu-btn" id="menu-btn" aria-label="Open navigation" aria-expanded="false" aria-controls="side"></button>
<a href="/app" class="brand top-brand" data-nav>TestPilot</a><div class="top-spacer"></div><nav id="nav" aria-label="Account"></nav></header>
<main id="app" tabindex="-1" aria-live="polite"></main></div></div>
<div class="scrim" id="scrim" hidden></div><div class="toasts" id="toasts" role="status" aria-live="polite"></div>
<script src="/static/icons.js" defer></script><script src="/static/app.js" defer></script></body></html>`;

export async function dashboardRoutes(app: FastifyInstance) {
  const files = new Map<string, Buffer>();
  for (const f of Object.keys(STATIC)) files.set(f, await readFile(join(STATIC_DIR, f)));
  const page = async (_req: any, reply: any) => reply.header('content-type', 'text/html; charset=utf-8').header('content-security-policy', CSP)
    .header('x-frame-options', 'DENY').header('cross-origin-opener-policy', 'same-origin').send(shell);
  for (const p of PAGES) app.get(p, page);
  app.get('/', async (_req, reply) => reply.redirect('/app'));
  app.get('/favicon.ico', async (_req, reply) => reply.redirect('/static/favicon.svg'));
  app.get('/static/:file', async (req, reply) => {
    const f = String((req.params as any).file);
    const body = Object.hasOwn(STATIC, f) ? files.get(f) : undefined;   // fixed allow-list: no paths, no traversal
    if (!body) return reply.code(404).send({ error: 'not_found' });
    return reply.header('content-type', STATIC[f]).header('cache-control', f.endsWith('.woff2') ? 'public, max-age=31536000, immutable' : 'no-cache').send(body);
  });
}
