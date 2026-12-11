-- Per-user search settings (Settings → Advanced): the few retrieval variables a user may tune.
-- A row exists only while the user has changed something; no row means "use the defaults".
-- The exact limits are enforced by the API (apps/api/src/settings/rag-settings.ts); the CHECKs
-- here only refuse nonsense, so the limits can be tuned later without another migration.

CREATE TABLE user_rag_settings (
  user_id              uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  chunk_tokens         int NOT NULL CHECK (chunk_tokens BETWEEN 50 AND 2000),
  chunk_overlap_tokens int NOT NULL CHECK (chunk_overlap_tokens BETWEEN 0 AND 1000),
  passages_per_answer  int NOT NULL CHECK (passages_per_answer BETWEEN 1 AND 50),
  search_depth         int NOT NULL CHECK (search_depth BETWEEN 1 AND 200),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (chunk_overlap_tokens <= chunk_tokens)
);

ALTER TABLE user_rag_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON user_rag_settings FOR ALL TO docschat_app
  USING (user_id = nullif(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = nullif(current_setting('app.user_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON user_rag_settings TO docschat_app;

-- The sizes a version was split with, so the UI can say so and offer to split it again after the
-- user changes them. NULL for versions processed before the sizes were recorded.
ALTER TABLE document_versions
  ADD COLUMN chunk_tokens int,
  ADD COLUMN chunk_overlap_tokens int;
