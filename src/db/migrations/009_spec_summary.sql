-- Round 14: the endpoint list is saved at upload, so viewing a spec never re-parses it.
ALTER TABLE api_specs ADD COLUMN endpoints jsonb NOT NULL DEFAULT '[]';
ALTER TABLE api_specs ADD COLUMN server_hints jsonb NOT NULL DEFAULT '[]';
