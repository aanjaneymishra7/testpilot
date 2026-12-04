-- SCOPE-15: personal preferences (theme, motion, date & time, start page), kept on the account so they follow the user.
ALTER TABLE users ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;
