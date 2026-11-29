-- Round 28: metrics read "runs started in the last hour" through this index instead of scanning the table.
CREATE INDEX IF NOT EXISTS runs_started_idx ON runs (started_at) WHERE started_at IS NOT NULL;
