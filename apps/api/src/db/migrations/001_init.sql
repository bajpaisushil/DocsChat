-- DocsChat schema v1
--
-- Tenant isolation model
--   * The API connects as the database owner ("system" role) for auth, jobs and migrations.
--   * Every query that touches a user's documents or chats runs inside a transaction that does
--       SET LOCAL ROLE docschat_app;  SELECT set_config('app.user_id', <uuid>, true);
--     docschat_app has NO bypass and every tenant table has a row-level-security policy keyed on
--     app.user_id, so Postgres itself refuses to return another user's rows — even if a query
--     forgets a WHERE clause.
--   * Deletes are hard deletes with ON DELETE CASCADE: when a document goes, its versions, file
--     bytes, chunks/embeddings and jobs go in the same transaction.

CREATE EXTENSION IF NOT EXISTS vector;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'docschat_app') THEN
    CREATE ROLE docschat_app NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF NOT pg_has_role(current_user, 'docschat_app', 'MEMBER') THEN
    EXECUTE format('GRANT docschat_app TO %I', current_user);
  END IF;
END
$$;

-- ------------------------------------------------------------------------------------------------
-- Accounts (system role only)
-- ------------------------------------------------------------------------------------------------

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email         text NOT NULL,
  name          text NOT NULL,
  password_hash text NOT NULL,
  privacy_mode  text NOT NULL DEFAULT 'standard' CHECK (privacy_mode IN ('standard', 'local_only')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE, -- sha256(token); the raw token only ever lives in the cookie
  user_agent   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

-- Server-wide settings (e.g. the active local model). System role only.
CREATE TABLE app_settings (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------------------------------------
-- Documents & versions (tenant tables)
-- ------------------------------------------------------------------------------------------------

CREATE TABLE documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title              text NOT NULL,
  name_key           text NOT NULL, -- normalised filename used to suggest "new version of …"
  current_version_id uuid,          -- the ONLY version retrieval may read; set when a version becomes ready
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_user_idx ON documents (user_id, updated_at DESC);
CREATE INDEX documents_name_key_idx ON documents (user_id, name_key);

CREATE TABLE document_versions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  document_id    uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  version_number int  NOT NULL,
  filename       text NOT NULL,
  mime_type      text NOT NULL,
  file_kind      text NOT NULL CHECK (file_kind IN ('pdf', 'docx', 'txt', 'md', 'csv', 'xlsx')),
  size_bytes     bigint NOT NULL,
  sha256         text NOT NULL,
  status         text NOT NULL CHECK (status IN ('uploading', 'queued', 'processing', 'ready', 'failed', 'superseded')),
  stage          text,
  progress       real NOT NULL DEFAULT 0,
  error          text,
  page_count     int,
  chunk_count    int,
  warnings       jsonb NOT NULL DEFAULT '[]'::jsonb,
  overview       jsonb,
  embedding_model text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  processed_at   timestamptz,
  superseded_at  timestamptz,
  UNIQUE (document_id, version_number)
);
CREATE INDEX document_versions_doc_idx ON document_versions (document_id, version_number DESC);
CREATE INDEX document_versions_sha_idx ON document_versions (user_id, sha256);

ALTER TABLE documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id) REFERENCES document_versions (id)
  ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;

-- Original file bytes, stored in ≤4 MB parts so uploads work behind serverless body limits and a
-- document delete removes the file in the same transaction as everything derived from it.
CREATE TABLE file_parts (
  version_id uuid NOT NULL REFERENCES document_versions (id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  part_no    int  NOT NULL CHECK (part_no >= 0),
  data       bytea NOT NULL,
  PRIMARY KEY (version_id, part_no)
);

-- Retrieval units. Only chunks whose version_id = documents.current_version_id are ever searched;
-- chunks of superseded versions are deleted when the new version goes live.
CREATE TABLE chunks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  document_id  uuid NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  version_id   uuid NOT NULL REFERENCES document_versions (id) ON DELETE CASCADE,
  chunk_index  int  NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('text', 'table')),
  section_path text NOT NULL DEFAULT '',
  page_start   int,
  page_end     int,
  content      text NOT NULL,
  token_count  int  NOT NULL,
  flags        jsonb NOT NULL DEFAULT '{}'::jsonb, -- { suspicious?: true, ocr?: true }
  embedding    vector(384),                        -- NULL until embedded (embedding is resumable)
  tsv          tsvector GENERATED ALWAYS AS (
                 to_tsvector('english'::regconfig, section_path || ' ' || content)
               ) STORED,
  UNIQUE (version_id, chunk_index)
);
CREATE INDEX chunks_user_version_idx ON chunks (user_id, version_id);
CREATE INDEX chunks_version_unembedded_idx ON chunks (version_id) WHERE embedding IS NULL;
CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);
-- Deliberately no ANN (HNSW/IVFFlat) index: retrieval is an exact scan over ONE user's current
-- chunks. Filtered ANN in a multi-tenant table can silently return too few rows; exact search is
-- fast at this scale. See README "Decisions".

-- ------------------------------------------------------------------------------------------------
-- Conversations (tenant tables)
-- ------------------------------------------------------------------------------------------------

CREATE TABLE conversations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title        text NOT NULL DEFAULT 'New chat',
  document_ids uuid[], -- NULL = all documents
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_user_idx ON conversations (user_id, updated_at DESC);

CREATE TABLE messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  role            text NOT NULL CHECK (role IN ('user', 'assistant')),
  content         text NOT NULL,
  status          text NOT NULL DEFAULT 'complete'
                  CHECK (status IN ('streaming', 'complete', 'error', 'stopped', 'redacted')),
  reply_to        uuid REFERENCES messages (id) ON DELETE CASCADE, -- assistant -> the user message it answers
  client_id       text, -- idempotency key for user messages
  answer_status   text CHECK (answer_status IN ('verified', 'partial', 'unverified', 'not_found', 'passages_only')),
  provider        text,
  model           text,
  fallback_reason text,
  verification    jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (conversation_id, client_id)
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX messages_reply_idx ON messages (reply_to);

-- Citations snapshot the passage text so old answers stay readable after a document gets a new
-- version. Deleting a document redacts every answer that cited it and deletes these rows.
CREATE TABLE message_citations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  message_id     uuid NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  marker         int  NOT NULL,
  document_id    uuid REFERENCES documents (id) ON DELETE SET NULL,
  version_id     uuid REFERENCES document_versions (id) ON DELETE SET NULL,
  chunk_id       uuid REFERENCES chunks (id) ON DELETE SET NULL,
  document_title text NOT NULL,
  version_number int  NOT NULL,
  page_start     int,
  page_end       int,
  section_path   text,
  kind           text NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'table')),
  snippet        text NOT NULL,
  score          real,
  UNIQUE (message_id, marker)
);
CREATE INDEX message_citations_message_idx ON message_citations (message_id);
CREATE INDEX message_citations_document_idx ON message_citations (document_id);
CREATE INDEX message_citations_version_idx ON message_citations (version_id);

-- ------------------------------------------------------------------------------------------------
-- Background jobs (claimed by the worker as the system role; tenants may only enqueue their own)
-- ------------------------------------------------------------------------------------------------

CREATE TABLE jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  version_id   uuid NOT NULL REFERENCES document_versions (id) ON DELETE CASCADE,
  kind         text NOT NULL DEFAULT 'ingest' CHECK (kind IN ('ingest')),
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts     int  NOT NULL DEFAULT 0,
  max_attempts int  NOT NULL DEFAULT 3,
  run_after    timestamptz NOT NULL DEFAULT now(),
  locked_by    text,
  heartbeat_at timestamptz,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_claim_idx ON jobs (status, run_after);
CREATE INDEX jobs_version_idx ON jobs (version_id);

-- ------------------------------------------------------------------------------------------------
-- Per-user AI settings: bring-your-own keys (encrypted, AES-256-GCM) and provider order
-- ------------------------------------------------------------------------------------------------

CREATE TABLE user_api_keys (
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  provider       text NOT NULL CHECK (provider IN ('anthropic', 'openai', 'xai')),
  key_ciphertext bytea, -- iv(12) || tag(16) || ciphertext ; AAD binds it to (user_id, provider). NULL = no key
  key_last4      text,
  model          text,  -- model override, only used together with the user's own key
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider)
);

CREATE TABLE user_ai_settings (
  user_id        uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  provider_order text[] NOT NULL,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- ------------------------------------------------------------------------------------------------
-- Row-level security
-- ------------------------------------------------------------------------------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'documents', 'document_versions', 'file_parts', 'chunks',
    'conversations', 'messages', 'message_citations', 'jobs',
    'user_api_keys', 'user_ai_settings'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO docschat_app '
      'USING (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid) '
      'WITH CHECK (user_id = nullif(current_setting(''app.user_id'', true), '''')::uuid)',
      t
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO docschat_app', t);
  END LOOP;
END
$$;

GRANT USAGE ON SCHEMA public TO docschat_app;
-- docschat_app deliberately has NO privileges on users, sessions or app_settings.
