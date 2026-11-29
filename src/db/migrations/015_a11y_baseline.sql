-- Phase 7 step 4: accessibility issues have their own baseline item / diff kind.
ALTER TABLE baseline_items DROP CONSTRAINT IF EXISTS baseline_items_kind_check;
ALTER TABLE baseline_items ADD CONSTRAINT baseline_items_kind_check CHECK (kind IN ('screenshot', 'behaviour', 'a11y'));
ALTER TABLE run_diffs DROP CONSTRAINT IF EXISTS run_diffs_kind_check;
ALTER TABLE run_diffs ADD CONSTRAINT run_diffs_kind_check CHECK (kind IN ('screenshot', 'behaviour', 'a11y'));
