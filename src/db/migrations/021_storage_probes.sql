-- Phase 1: shared-storage check. Each process writes a probe file and a row; the web role checks it can read them all.
CREATE TABLE IF NOT EXISTS storage_probes (
  host  text PRIMARY KEY,
  role  text NOT NULL,
  token text NOT NULL,
  at    timestamptz NOT NULL DEFAULT now()
);
