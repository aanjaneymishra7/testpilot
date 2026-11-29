-- Phase 4 step 5: a minimal plan per org (limits live in src/orgs/plans.ts).
ALTER TABLE orgs ADD COLUMN IF NOT EXISTS plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro', 'team'));
