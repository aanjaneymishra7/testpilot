-- SCOPE-18: the person's name, and the organisation to create when they confirm their email.
ALTER TABLE users ADD COLUMN IF NOT EXISTS name text CHECK (name IS NULL OR length(name) BETWEEN 1 AND 100);
ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_org_name text CHECK (signup_org_name IS NULL OR length(signup_org_name) BETWEEN 1 AND 100);
