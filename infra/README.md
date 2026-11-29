# Phase 0: run isolation

Every test run executes in its **own short-lived container**. Even if a hostile website escaped Chrome, or our
engine had a bug, the run could not reach our infrastructure, the Docker host, cloud metadata, or other customers' runs.

| Layer | What it does | Where |
|---|---|---|
| Per-run container | `docker run --rm` per run, removed when it ends | `src/runner/docker.ts` |
| Non-root | uid 10001, owns only its own `/out/<run id>` folder | Dockerfile, runner |
| No privileges | all Linux capabilities dropped, `no-new-privileges` | runner |
| Syscall filter | custom seccomp: denies mount, bpf, keyctl, ptrace, kernel modules, io_uring, ... but keeps user namespaces so **Chrome's own sandbox stays fully on** (no `--no-sandbox`, no `SYS_ADMIN`) | `infra/seccomp-worker.json` |
| Read-only filesystem | root is read-only; `/tmp` is a small `noexec` tmpfs | runner |
| Resource limits | memory 2 GB (no swap), 1 CPU, 512 processes, 4096 files, 15 min wall clock | runner (env `TP_RUN_*`) |
| Network firewall | `tp-runs` bridge may reach **only the public internet**: private ranges, loopback, link-local/metadata, CGNAT, multicast are rejected; the Docker host itself is unreachable; containers can't talk to each other; no IPv6 | `infra/egress-firewall.sh` |
| App-level guard (still on) | URL guard + per-run egress proxy inside the container that decrypts HTTPS (per-run key, in memory only) and enforces safe mode on every request | `src/net/*` |
| No shared state | no API keys, no knowledge files, no other runs inside the container; config in via stdin, result out via stdout | `src/worker/runOne.ts` |

## Setup on the Docker host
```bash
docker build -f infra/Dockerfile -t testpilot-worker:1.0 .
sudo ./infra/egress-firewall.sh                  # create tp-runs network + firewall (re-run after reboot / Docker restart)
TESTPILOT_API_KEY=$(openssl rand -hex 32) TP_WORKER_IMAGE=testpilot-worker:1.0 npm run api
```
The API server refuses to start if the worker image or the `tp-runs` network is missing.
`TP_RUNNER=inprocess` disables containers for local development only (prints a warning).

Settings: `TP_RUN_TIMEOUT_MS` (900000), `TP_RUN_MEMORY` (2g), `TP_RUN_CPUS` (1), `TP_RUN_PIDS` (512), `TP_OUT_ROOT` (./output), `TP_RUN_NETWORK` (tp-runs), `TP_SECCOMP`.

## Verified (test/isolation.test.ts, run as root on a Docker host)
- inside a run container: uid 10001, CapEff/CapBnd = 0, NoNewPrivs = 1, Seccomp = 2, `/app` and `/etc` read-only
- Chrome's sandbox status inside the container: Namespace / PID / Network / Seccomp-BPF all **Yes**
- network: public internet reachable; Docker host (gateway and host IP), another run container, 10.x, 192.168.x and 169.254.169.254 all blocked. Control: a normal container on the same host *could* read the host service
- a full run inside a container explores the public site and never reaches the internal targets its pages link/redirect to
- time limit kills the run and removes the container; the memory limit is enforced by the kernel (exit 137)

## Known limits / next steps
- **Email OTP on the hosted service** needs a shared inbound-mail service (MX record, per-run addresses) instead of the in-container inbox, which customers' mail servers can't reach.
- **Per-customer separation in the API** (orgs, per-tenant keys and knowledge) is still to do; runs are isolated from each other, accounts are not yet.
- For stronger isolation than containers (shared kernel), run workers under **gVisor** (`--runtime=runsc`) or in Firecracker microVMs; the runner only needs a different `--runtime`.
- Apply the firewall on every worker host and keep it in your config management; also block egress at the cloud level (security groups / VPC rules) as a second layer.
