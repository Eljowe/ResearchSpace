-- The monthly budget must not bill local or subscription runs, and the
-- billing model comes from the provider, not the model id. `briefs` recorded
-- only the model, so `brief_usage_month` could not tell an OpenCode Go or
-- Ollama run from a pay-per-token one and every stored run counted against the
-- budget.
--
-- Nullable: rows written before this migration have no recorded provider and
-- keep the old, model-priced estimate.
ALTER TABLE briefs ADD COLUMN provider TEXT;
