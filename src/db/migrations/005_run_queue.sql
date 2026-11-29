-- The runs table is the job queue: workers claim queued runs with FOR UPDATE SKIP LOCKED.
-- attempts doubles as a fencing token: a worker only writes results for the attempt it claimed.
ALTER TABLE runs ADD COLUMN cancel_requested boolean NOT NULL DEFAULT false;
ALTER TABLE runs ADD COLUMN worker_id text CHECK (length(worker_id) <= 200);
ALTER TABLE runs ADD COLUMN skipped jsonb;            -- features dropped at submit (e.g. otpSecurity on unverified sites)
CREATE INDEX runs_queue_idx ON runs (created_at) WHERE status = 'queued';
CREATE INDEX runs_finished_idx ON runs (finished_at) WHERE finished_at IS NOT NULL;
