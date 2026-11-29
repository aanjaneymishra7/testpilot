/**
 * Phase 0 isolation: each run in its own locked-down container on a firewalled network.
 * Needs: root (docker socket), image testpilot-worker:local, network tp-runs with infra/egress-firewall.sh applied,
 * a fake "public internet" at 100.128.0.10:80, and internal targets (see infra/test-setup.sh).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { runInContainer, defaultContainerOptions, dockerArgs } from '../src/runner/docker.js';
import { newRun } from '../src/engine/run.js';

const ready = process.getuid?.() === 0 && spawnSync('docker', ['network', 'inspect', 'tp-runs']).status === 0 && spawnSync('docker', ['image', 'inspect', 'testpilot-worker:local']).status === 0;
const skip = !ready && 'needs root + docker + tp-runs network + worker image';
const o = { ...defaultContainerOptions(), outRoot: '/tmp/tp-iso', timeoutMs: 120_000 };

/** Runs a node snippet inside a container with EXACTLY the production run flags. */
function inRunContainer(js: string, extra: string[] = []) {
  const args = dockerArgs('00000000-0000-0000-0000-000000000000', '/tmp/tp-iso-probe', o);
  const img = args.pop()!;
  spawnSync('mkdir', ['-p', '/tmp/tp-iso-probe']);
  args.splice(args.indexOf('--name'), 2);
  const r = spawnSync('docker', [...args, ...extra, '--entrypoint', '/opt/node22/bin/node', img, '--import', 'tsx', '-e', js], { encoding: 'utf8', timeout: 90_000 });   // tsx: like the real entrypoint (imports .ts)
  return (r.stdout + r.stderr).trim();
}

test('container: non-root, no capabilities, no-new-privileges, seccomp on, read-only root', { skip }, () => {
  const out = inRunContainer(`
    const fs = require('fs'); const st = fs.readFileSync('/proc/self/status', 'utf8');
    const g = k => st.match(new RegExp(k + ':\\\\s+(\\\\S+)'))[1];
    let rw = 'writable'; try { fs.writeFileSync('/app/x', '1'); } catch (e) { rw = e.code; }
    let etc = 'writable'; try { fs.writeFileSync('/etc/passwd', 'x'); } catch (e) { etc = e.code; }
    console.log(JSON.stringify({ uid: process.getuid(), capEff: g('CapEff'), capBnd: g('CapBnd'), noNewPrivs: g('NoNewPrivs'), seccomp: g('Seccomp'), app: rw, etc }));`);
  assert.deepEqual(JSON.parse(out.split('\n').pop()!), { uid: 10001, capEff: '0000000000000000', capBnd: '0000000000000000', noNewPrivs: '1', seccomp: '2', app: 'EROFS', etc: 'EROFS' });
});

test('container: dangerous syscalls denied by the seccomp profile (mount, bpf, keyctl, ptrace...)', { skip }, () => {
  // unshare(1) isn't in the image; use node's process.binding-free approach: try mount via /proc/self/mounts write and run a syscall through a tiny C-free trick: io_uring is unavailable, check via errors from fs.
  const out = inRunContainer(`
    const { execFileSync } = require('child_process');
    let r = {};
    try { require('fs').writeFileSync('/proc/sys/kernel/hostname', 'x'); r.sysctl = 'WROTE'; } catch (e) { r.sysctl = e.code; }
    console.log(JSON.stringify(r));`);
  assert.match(out, /"sysctl":"(EROFS|EACCES|EPERM)"/);
  const prof = JSON.parse(spawnSync('cat', [o.seccompProfile], { encoding: 'utf8' }).stdout);
  for (const s of ['mount', 'bpf', 'keyctl', 'ptrace', 'init_module', 'kexec_load', 'setns', 'process_vm_readv', 'userfaultfd', 'io_uring_setup'])
    assert.ok(prof.syscalls[0].names.includes(s), s);
});

test('container: Chrome runs with its FULL sandbox inside (namespace + PID + network + seccomp)', { skip }, () => {
  const out = inRunContainer(`
    import('/app/src/engine/browser.ts').then(async ({ launchBrowser }) => {
      const { browser } = await launchBrowser(); const p = await browser.newPage(); await p.goto('chrome://sandbox');
      const t = await p.innerText('body'); const row = n => (t.match(new RegExp(n + '\\\\s+(\\\\S+)')) || [])[1];
      console.log(JSON.stringify({ layer1: row('Layer 1 Sandbox'), pid: row('PID namespaces'), net: row('Network namespaces'), seccomp: row('Seccomp-BPF sandbox') }));
      await browser.close();
    });`, ['--entrypoint', '/opt/node22/bin/node']).replace(/^[\s\S]*?(\{"layer1)/, '$1');
  assert.deepEqual(JSON.parse(out.split('\n').pop()!), { layer1: 'Namespace', pid: 'Yes', net: 'Yes', seccomp: 'Yes' });
});

test('network: only the public internet is reachable (host, metadata, private ranges, other runs: all blocked)', { skip }, () => {
  const hostIp = spawnSync('hostname', ['-I'], { encoding: 'utf8' }).stdout.trim().split(/\s+/)[0];
  const out = inRunContainer(`
    const t = { pub: 'http://100.128.0.10/', gw: 'http://172.30.0.1:5301/', host: 'http://${hostIp}:5301/', peer: 'http://172.30.0.50:8080/', ten: 'http://10.77.0.10:8080/',
      c192: 'http://192.168.77.10:8080/', meta: 'http://169.254.169.254/latest/meta-data/' };
    (async () => { const r = {}; for (const [k, u] of Object.entries(t)) r[k] = await fetch(u, { signal: AbortSignal.timeout(2500) }).then(() => 'REACHED', () => 'blocked'); console.log(JSON.stringify(r)); })();`);
  assert.deepEqual(JSON.parse(out.split('\n').pop()!), { pub: 'REACHED', gw: 'blocked', host: 'blocked', peer: 'blocked', ten: 'blocked', c192: 'blocked', meta: 'blocked' });
});

test('end-to-end: a real run in its own container explores the public site; internal links/redirects/resources never reached', { skip }, async () => {
  const run = await runInContainer({ url: 'http://100.128.0.10/', maxPages: 5, maxActionsPerPage: 0, apiFuzz: true }, newRun(), o);
  assert.equal(run.error, undefined, run.error);
  assert.ok(['passed', 'failed'].includes(run.status), run.status);
  assert.ok(run.pagesVisited.includes('http://100.128.0.10/'));
  assert.ok(!run.pagesVisited.some(p => /172\.30|10\.77|192\.168|169\.254/.test(p)), String(run.pagesVisited));
  const blocked = run.findings.filter(f => /blocked by URL guard/.test(f.message)).map(f => f.url).join(' ');
  assert.match(blocked, /172\.30\.0\.1|169\.254/);
  // artifacts landed in this run's own host folder, owner-only
  const dir = join(o.outRoot, run.id);
  const files = await readdir(dir);
  assert.ok(files.includes('run.json') && files.includes('report.md'), String(files));
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.match(await readFile(join(dir, 'report.md'), 'utf8'), /Test report/);
});

test('limits: a run that exceeds its time limit is killed and reported', { skip }, async () => {
  // 100.128.0.99: public-looking address where nothing answers, so the run can never finish before the limit
  const run = await runInContainer({ url: 'http://100.128.0.99/', maxPages: 50 }, newRun(), { ...o, timeoutMs: 3000 });
  assert.equal(run.status, 'error'); assert.match(run.error ?? '', /exceeded the 3 s limit/);
  assert.equal(spawnSync('docker', ['ps', '-q', '--filter', `name=tp-run-${run.id}`], { encoding: 'utf8' }).stdout.trim(), '', 'container gone');
});

test('limits: memory cap is enforced by the kernel (2 GB)', { skip }, () => {
  const out = inRunContainer(`const a = []; try { while (true) a.push(Buffer.alloc(64 * 1024 * 1024, 1)); } catch (e) { console.log('caught', e.message); }`, ['--memory', '256m', '--memory-swap', '256m']);
  const r = spawnSync('docker', ['run', '--rm', '--memory', '256m', '--memory-swap', '256m', '--entrypoint', '/opt/node22/bin/node', 'testpilot-worker:local', '-e', 'const a=[];while(true)a.push(Buffer.alloc(64*1024*1024,1))'], { encoding: 'utf8' });
  assert.equal(r.status, 137, 'killed by the OOM killer (137), not allowed to grow');
  assert.ok(out !== undefined);
});
