-- Round 27: findings muted after the run (rule created later) are shown muted only while the rule is active.
ALTER TABLE findings ADD COLUMN IF NOT EXISTS muted_retro boolean NOT NULL DEFAULT false;
