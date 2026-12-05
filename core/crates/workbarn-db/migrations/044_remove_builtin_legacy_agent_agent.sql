-- Remove the built-in `legacy_agent` agent ("Built-in agent").
--
-- The in-process legacy_agent engine was removed from the backend, so the seeded
-- internal agent row (001, later patched by 015 / 016 / 038) no longer has a
-- runtime behind it. Dropping the row takes the agent out of every catalog
-- read (agent management, assistant binding, team / cron / channel pickers).
--
-- Earlier migrations are intentionally left untouched (their checksums are
-- recorded in `_sqlx_migrations`); this migration only undoes their seed.
--
-- What is NOT touched:
--   * `conversations` / `messages` rows with `type = 'legacy_agent'` stay as they
--     are. They remain listable and their history stays readable; the
--     application layer rejects sending to them with an explicit
--     "deprecated runtime" error.
--   * Assistant definitions, overlays, cron jobs and team members that still
--     reference this agent keep their rows. They resolve to a missing agent
--     until the user rebinds them; the auto-generated assistant for this
--     agent is hidden by the application once its agent row is gone.
--
-- The row is addressed by `agent_type` + `agent_source` (the same predicate
-- 015 / 016 use) rather than by seed id, so a database whose row id drifted
-- is still cleaned up. Idempotent: a second run deletes nothing.
DELETE FROM agent_metadata
WHERE agent_type = 'legacy_agent'
  AND agent_source = 'internal';
