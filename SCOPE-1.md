# Phase 1: Scale-out readiness (SCOPE, awaiting approval)

Goal: several web servers, workers and schedulers can run safely against one Postgres, with bounded load and visible health.
The existing guarantees are kept: each run is claimed once, active tests are never retried, and a crashed run is reaped as an error.
No new dependencies; no cloud vendor chosen.

## Step 1: One scheduler per job
- Each scheduled job (stale-run reaper, retention sweep, domain re-checks, inbox prune) takes a Postgres advisory lock (`pg_try_advisory_lock`), so with several scheduler instances it runs once per cycle.
- Test: two schedulers, a counted job, run once.

## Step 2: Bounded queue
- `TP_MAX_QUEUED_TOTAL` (default 500): a cap across all orgs, checked in the same transaction as the per-org cap. Above it: `429 queue_full` with Retry-After.
- Test: concurrent submits never exceed the cap.

## Step 3: Database pool settings
- `TP_DB_POOL_MAX` (default 10) and `TP_DB_STATEMENT_TIMEOUT_MS` (default 15000), validated at start.
- RUNNING.md gets a sizing guide: web + workers + scheduler per process, against Postgres max_connections.

## Step 4: Graceful shutdown
- On SIGTERM: stop claiming, let running runs finish for up to `TP_SHUTDOWN_GRACE_SEC` (default 60), then cancel them cleanly (status cancelled; never retried), stop the recorder sessions, close the pool.
- Test: a slow run finishes within the grace period; a run past it ends cancelled, not error and not re-queued.

## Step 5: Health and metrics
- `/healthz` (process alive) and `/readyz` (database answers within 2 s).
- `/internal/metrics` (JSON; requires `TP_METRICS_TOKEN` as a Bearer token, off when the token is unset): queue depth, oldest-queued wait, running/failed/error counts (last hour), workers seen by heartbeat, DB pool (total/idle/waiting) and query latency, report/storage write failures, recorder sessions.
- Optional one-line JSON log every `TP_METRICS_LOG_SEC`.
- No credentials, emails, URLs or run data. Tests for auth, content and no-leak.

## Step 6: Artifact storage: decision needed
Run files and baselines are on local disk today, so web and workers must share one folder.
- **(a)** Document the rule + a startup check that writes a probe file from the worker and reads it from web (fails loudly if not shared).
- **(b) recommended**: (a) + a small `Storage` interface (put/get/list/delete/stream) with the local-disk implementation used everywhere files are read or written, so S3-compatible storage can be added later without touching callers.
- **(c)**: (b) + an S3-compatible implementation (needs `@aws-sdk/client-s3` and credentials when deployed).

## Step 7: Bounded load test
- `npm run loadtest`: N workers (in-process stand-in executor), M orgs, K runs. Checks: no run executes twice, per-org running limit holds, the queue drains, and the global cap holds.
- Prints wait-time p50/p95 and claim latency. Targets are deployment-specific; none are invented.

## Step 8: Wrap-up
Full suite + typecheck · break-it round · REVIEW-RESPONSE.md · RUNNING.md · zip.
