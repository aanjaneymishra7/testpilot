-- Phase 6 step 3: Bitbucket signs webhooks with HMAC, so its secret must be recoverable (encrypted, AAD = link id).
ALTER TABLE host_links ADD COLUMN IF NOT EXISTS hook_secret_enc bytea;
