-- =============================================================================
-- 041_kernel_memory_knowledge.sql
-- P2.1 长期记忆 + 知识检索：记忆、知识库、检索审计，以及聊天租户/引用列。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 按分号切分）；
--   * 中文检索依赖应用侧分词写入 search_text，索引只对 search_text 建 GIN；
--   * embedding 使用 REAL[]，应用侧算余弦；pgvector 见 migrations/optional/044。
-- =============================================================================

-- ---------- 1. 长期记忆 ----------
CREATE TABLE IF NOT EXISTS public.kernel_memories (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  user_id         TEXT,
  org_id          TEXT,
  scope           TEXT NOT NULL DEFAULT 'user',
  scope_key       TEXT,
  kind            TEXT NOT NULL DEFAULT 'fact',
  content         TEXT NOT NULL,
  structured      JSONB,
  source          TEXT NOT NULL DEFAULT 'manual',
  source_ref      TEXT,
  confidence      NUMERIC(4,3) NOT NULL DEFAULT 1.0,
  sensitivity     TEXT NOT NULL DEFAULT 'internal',
  content_hash    TEXT NOT NULL,
  search_text     TEXT NOT NULL DEFAULT '',
  embedding       REAL[],
  embedding_model TEXT,
  embedding_dim   INTEGER,
  expires_at      TIMESTAMPTZ,
  deleted_at      TIMESTAMPTZ,
  superseded_by   TEXT,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kernel_memories_dedupe
  ON public.kernel_memories (tenant_id, COALESCE(user_id, ''), content_hash)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_kernel_memories_scope
  ON public.kernel_memories (tenant_id, scope, scope_key, deleted_at);

CREATE INDEX IF NOT EXISTS idx_kernel_memories_user
  ON public.kernel_memories (tenant_id, user_id, deleted_at);

CREATE INDEX IF NOT EXISTS idx_kernel_memories_expire
  ON public.kernel_memories (expires_at)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_kernel_memories_search
  ON public.kernel_memories USING GIN (to_tsvector('simple', search_text));

-- ---------- 2. 知识库 ----------
CREATE TABLE IF NOT EXISTS public.kernel_knowledge_bases (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  name            TEXT NOT NULL,
  description     TEXT,
  visibility      TEXT NOT NULL DEFAULT 'private',
  status          TEXT NOT NULL DEFAULT 'active',
  embedding_model TEXT,
  embedding_dim   INTEGER,
  chunk_size      INTEGER NOT NULL DEFAULT 700,
  chunk_overlap   INTEGER NOT NULL DEFAULT 80,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_bases_tenant
  ON public.kernel_knowledge_bases (tenant_id, status);

CREATE TABLE IF NOT EXISTS public.kernel_knowledge_acl (
  kb_id        TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id   TEXT NOT NULL,
  permission   TEXT NOT NULL DEFAULT 'read',
  PRIMARY KEY (kb_id, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_acl_subject
  ON public.kernel_knowledge_acl (subject_type, subject_id);

CREATE TABLE IF NOT EXISTS public.kernel_knowledge_documents (
  id           TEXT PRIMARY KEY,
  kb_id        TEXT NOT NULL REFERENCES public.kernel_knowledge_bases(id) ON DELETE CASCADE,
  tenant_id    TEXT NOT NULL DEFAULT 't-default',
  title        TEXT NOT NULL,
  source_type  TEXT NOT NULL DEFAULT 'file',
  file_id      TEXT,
  uri          TEXT,
  checksum     TEXT NOT NULL,
  version      INTEGER NOT NULL DEFAULT 1,
  parse_kind   TEXT,
  status       TEXT NOT NULL DEFAULT 'pending',
  chunk_count  INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  acl          JSONB,
  created_by   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at   TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_documents_checksum
  ON public.kernel_knowledge_documents (kb_id, checksum)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_knowledge_documents_kb
  ON public.kernel_knowledge_documents (kb_id, deleted_at);

CREATE TABLE IF NOT EXISTS public.kernel_knowledge_chunks (
  id              TEXT PRIMARY KEY,
  kb_id           TEXT NOT NULL,
  document_id     TEXT NOT NULL REFERENCES public.kernel_knowledge_documents(id) ON DELETE CASCADE,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  seq             INTEGER NOT NULL,
  content         TEXT NOT NULL,
  search_text     TEXT NOT NULL DEFAULT '',
  token_count     INTEGER NOT NULL DEFAULT 0,
  metadata        JSONB,
  content_hash    TEXT NOT NULL,
  embedding       REAL[],
  embedding_model TEXT,
  embedding_dim   INTEGER,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at      TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_chunks_doc_seq
  ON public.kernel_knowledge_chunks (document_id, seq);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_kb
  ON public.kernel_knowledge_chunks (kb_id, deleted_at);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_search
  ON public.kernel_knowledge_chunks USING GIN (to_tsvector('simple', search_text));

-- ---------- 3. 聊天补租户 / 用户 / 引用列 ----------
ALTER TABLE public.chat_sessions ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE public.chat_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS citations JSONB;

UPDATE public.chat_sessions SET user_id = created_by WHERE user_id IS NULL;
UPDATE public.chat_sessions SET tenant_id = 't-default' WHERE tenant_id IS NULL;
UPDATE public.chat_messages m
   SET tenant_id = s.tenant_id, user_id = s.user_id
  FROM public.chat_sessions s
 WHERE m.session_id = s.id
   AND (m.tenant_id IS NULL OR m.user_id IS NULL);

CREATE INDEX IF NOT EXISTS idx_chat_sessions_tenant_user
  ON public.chat_sessions (tenant_id, user_id, updated_at);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session_time
  ON public.chat_messages (session_id, created_at);

-- ---------- 4. 检索审计 ----------
CREATE TABLE IF NOT EXISTS public.kernel_retrieval_queries (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL DEFAULT 't-default',
  user_id     TEXT,
  mode        TEXT NOT NULL,
  query_hash  TEXT NOT NULL,
  filters     JSONB,
  kb_ids      TEXT[],
  hits        INTEGER NOT NULL DEFAULT 0,
  degraded    BOOLEAN NOT NULL DEFAULT FALSE,
  latency_ms  INTEGER,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_retrieval_queries_tenant
  ON public.kernel_retrieval_queries (tenant_id, created_at DESC);

-- ---------- 5. 保留策略默认值 ----------
INSERT INTO public.kernel_retention_defaults (resource_type, retain_days, action) VALUES
  ('memories',          365, 'delete'),
  ('knowledge_chunks',  365, 'delete'),
  ('retrieval_queries',  90, 'delete')
ON CONFLICT (resource_type) DO NOTHING;
