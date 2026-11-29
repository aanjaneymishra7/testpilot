import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser, UnsafeBrowserError } from '../src/engine/browser.js';

const isRoot = process.getuid?.() === 0;

/** Every sandbox layer we depend on must be on; the "adequately sandboxed" summary alone is NOT enough (it stays true with seccomp off). */
export async function sandboxStatus(browser: import('playwright-core').Browser) {
  const p = await browser.newPage();
  await p.goto('chrome://sandbox');
  const t = await p.innerText('body');
  await p.close();
  const row = (name: string) => t.match(new RegExp(`${name}\\s+(\\S+)`))?.[1];
  return { layer1: row('Layer 1 Sandbox'), pid: row('PID namespaces'), net: row('Network namespaces'), seccomp: row('Seccomp-BPF sandbox') };
}

test('browser has ALL sandbox layers on (namespace, PID, network, seccomp)', { skip: isRoot && 'running as root' }, async () => {
  const { browser, sandboxed } = await launchBrowser();
  try {
    assert.equal(sandboxed, true);
    assert.deepEqual(await sandboxStatus(browser), { layer1: 'Namespace', pid: 'Yes', net: 'Yes', seccomp: 'Yes' });
  } finally { await browser.close(); }
});

test('any flag outside the allowlist is rejected (incl. ways to weaken the sandbox)', async () => {
  for (const flag of ['--no-sandbox', '--no-sandbox=1', '--NO-SANDBOX', '--disable-seccomp-filter-sandbox', '--disable-namespace-sandbox',
    '--single-process', '--no-zygote', '--disable-gpu-sandbox', '--disable-setuid-sandbox', '--proxy-server=http://evil:1', '--remote-debugging-port=9222', '--disable-web-security']) {
    await assert.rejects(launchBrowser({ args: [flag] }), UnsafeBrowserError, flag);
  }
});

test('as root without opt-in: refuses to launch', { skip: !isRoot && 'not root' }, async () => {
  const prev = process.env.TESTPILOT_ALLOW_ROOT_BROWSER;
  delete process.env.TESTPILOT_ALLOW_ROOT_BROWSER;
  try { await assert.rejects(launchBrowser(), UnsafeBrowserError); }
  finally { if (prev !== undefined) process.env.TESTPILOT_ALLOW_ROOT_BROWSER = prev; }
});
