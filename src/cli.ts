#!/usr/bin/env node
import { executeRun } from './engine/run.js';

// Last-resort safety net: one bad request must never take down every run in this process.
process.on('unhandledRejection', e => console.error('[testpilot] unhandled rejection (contained):', (e as any)?.message ?? e));
process.on('uncaughtException', e => console.error('[testpilot] uncaught exception (contained):', e?.message ?? e));


const args = process.argv.slice(2);
const flag = (n: string) => args.find(a => a.startsWith(`--${n}=`))?.split('=').slice(1).join('=');
const url = args.find(a => !a.startsWith('--'));
if (!url) {
  console.log(`Usage: testpilot <url> [options]
  --pages=10            max pages to explore
  --login=<url>         login page (or set loginUrl in knowledge/*.md)
  --otp=email|sms|totp  how the OTP arrives
  --user=<email|phone>  login identifier (default: fresh test-inbox address)
  --totp-secret=<b32>   authenticator secret
  --forms               run form validation (edge-case inputs)
  --api-fuzz            API manipulation tests (staging only)
  --no-otp-security     skip OTP security checks
  --knowledge=<dir>     knowledge dir (default ./knowledge)
  --aggressive          ALSO run tests that write data / may lock accounts (write-API fuzzing,
                        OTP brute force, destructive forms). Only against staging + test accounts!
  --insecure-tls        accept a self-signed / invalid TLS certificate on the tested site (staging only)
  --block-private       refuse localhost/private-network targets (default: allowed in CLI)
  --show                show the browser`);
  process.exit(1);
}

const login = flag('login');
const r = await executeRun({
  url,
  maxPages: Number(flag('pages') ?? 10),
  apiFuzz: args.includes('--api-fuzz'),
  formValidation: args.includes('--forms'),
  otpSecurity: !args.includes('--no-otp-security'),
  headless: !args.includes('--show'),
  knowledgeDir: flag('knowledge'),
  allowPrivate: !args.includes('--block-private'),
  aggressive: args.includes('--aggressive'),
  insecureTls: args.includes('--insecure-tls'),
  auth: login ? { loginUrl: new URL(login, url).href, otp: (flag('otp') as any) ?? 'none', identifier: flag('user'), totpSecret: flag('totp-secret') } : undefined,
});
console.log(`\nRun ${r.id}: ${r.status.toUpperCase()}`);
if (r.auth) console.log(`Login: ${r.auth.loggedIn ? 'OK' : 'FAILED'} (${r.auth.method}, ${r.auth.identifier})`);
console.log(`Pages: ${r.pagesVisited.length} | Actions: ${r.steps.length} | Network calls: ${r.requests.length} | Findings: ${r.findings.length}`);
for (const f of r.findings) console.log(` [${f.severity}] ${f.type}: ${f.message}`);
if (r.error) console.log('Error:', r.error);
console.log('Report: ' + r.artifacts.find(a => a.endsWith('report.md')));
process.exit(r.status === 'passed' ? 0 : 1);
