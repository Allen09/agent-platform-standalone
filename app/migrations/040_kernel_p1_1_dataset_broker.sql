-- =============================================================================
-- 040_kernel_p1_1_dataset_broker.sql
-- P1.1 数据访问治理 / DatasetBroker。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 按分号切分），append-only 用 RULE；
--   * 数据集定义按版本快照冻结，运行期只读 snapshot；
--   * query_audit 逐租户独立哈希链，主审计链通过锚定表关联。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_datasets (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  dataset_key       TEXT NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1,
  name              TEXT NOT NULL,
  description       TEXT,
  connection_ref    TEXT NOT NULL,
  schema_name       TEXT NOT NULL,
  relation_name     TEXT NOT NULL,
  relation_kind     TEXT NOT NULL CHECK (relation_kind IN ('table', 'view')),
  row_scope         TEXT NOT NULL CHECK (row_scope IN ('tenant', 'org', 'user', 'global')),
  tenant_column     TEXT,
  org_column        TEXT,
  owner_column      TEXT,
  max_rows          INTEGER NOT NULL DEFAULT 1000 CHECK (max_rows > 0),
  max_scan_bytes    BIGINT NOT NULL CHECK (max_scan_bytes > 0),
  query_timeout_ms  INTEGER NOT NULL DEFAULT 10000 CHECK (query_timeout_ms > 0),
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft', 'active', 'deprecated', 'disabled')),
  catalog_hash      TEXT NOT NULL,
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, dataset_key, version)
);

CREATE INDEX IF NOT EXISTS idx_kernel_datasets_tenant_key
  ON public.kernel_datasets (tenant_id, dataset_key, version DESC);

CREATE TABLE IF NOT EXISTS public.kernel_dataset_columns (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  dataset_id      TEXT NOT NULL,
  ordinal         INTEGER NOT NULL,
  column_name     TEXT NOT NULL,
  data_type       TEXT NOT NULL,
  nullable        BOOLEAN NOT NULL DEFAULT TRUE,
  sensitivity     TEXT NOT NULL DEFAULT 'internal'
                  CHECK (sensitivity IN ('public', 'internal', 'confidential', 'pii')),
  mask_type       TEXT,
  mask_field_key  TEXT,
  usage           TEXT NOT NULL DEFAULT 'select'
                  CHECK (usage IN ('select', 'select_filter', 'free')),
  hidden          BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_roles   TEXT[] NOT NULL DEFAULT '{admin,member,viewer}',
  denied_roles    TEXT[] NOT NULL DEFAULT '{}',
  UNIQUE (dataset_id, column_name)
);

CREATE INDEX IF NOT EXISTS idx_kernel_dataset_columns_dataset
  ON public.kernel_dataset_columns (dataset_id, ordinal);

CREATE TABLE IF NOT EXISTS public.kernel_dataset_row_policies (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  dataset_id      TEXT NOT NULL,
  column_name     TEXT NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('tenant', 'actor', 'org_subtree')),
  operator        TEXT NOT NULL CHECK (operator IN ('=', 'IN')),
  required        BOOLEAN NOT NULL DEFAULT TRUE,
  description     TEXT
);

CREATE INDEX IF NOT EXISTS idx_kernel_dataset_row_policies_dataset
  ON public.kernel_dataset_row_policies (dataset_id);

CREATE TABLE IF NOT EXISTS public.kernel_dataset_versions (
  dataset_id      TEXT NOT NULL,
  version         INTEGER NOT NULL,
  tenant_id       TEXT NOT NULL,
  snapshot        JSONB NOT NULL,
  catalog_hash    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN ('active', 'deprecated', 'disabled')),
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (dataset_id, version)
);

CREATE INDEX IF NOT EXISTS idx_kernel_dataset_versions_tenant
  ON public.kernel_dataset_versions (tenant_id, status);

CREATE TABLE IF NOT EXISTS public.kernel_query_audit (
  id                  TEXT PRIMARY KEY,
  tenant_id           TEXT NOT NULL,
  seq                 BIGINT NOT NULL,
  query_id            TEXT NOT NULL,
  phase               TEXT NOT NULL CHECK (phase IN ('started', 'finished', 'denied')),
  scenario_key        TEXT NOT NULL,
  instance_id         TEXT,
  run_id              TEXT,
  dataset_key         TEXT NOT NULL,
  dataset_version     INTEGER NOT NULL,
  actor_id            TEXT,
  actor_role          TEXT,
  org_scope           JSONB NOT NULL DEFAULT '[]'::jsonb,
  sql_text            TEXT,
  sql_digest          TEXT NOT NULL,
  params_digest       TEXT,
  plan_digest         TEXT,
  est_scan_bytes      BIGINT,
  actual_scan_bytes   BIGINT,
  scan_actual_source  TEXT,
  row_count           INTEGER,
  truncated           BOOLEAN NOT NULL DEFAULT FALSE,
  decision            TEXT NOT NULL CHECK (decision IN ('allowed', 'denied', 'failed')),
  error_code          TEXT,
  masked_fields       JSONB NOT NULL DEFAULT '[]'::jsonb,
  prev_hash           TEXT NOT NULL,
  hash                TEXT NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_query_audit_tenant_time
  ON public.kernel_query_audit (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_query_audit_query
  ON public.kernel_query_audit (tenant_id, query_id, phase);

DROP RULE IF EXISTS kernel_query_audit_no_update ON public.kernel_query_audit;
CREATE RULE kernel_query_audit_no_update AS ON UPDATE TO public.kernel_query_audit DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_query_audit_no_delete ON public.kernel_query_audit;
CREATE RULE kernel_query_audit_no_delete AS ON DELETE TO public.kernel_query_audit DO INSTEAD NOTHING;

CREATE TABLE IF NOT EXISTS public.kernel_query_audit_anchors (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  anchor_event_id   TEXT NOT NULL,
  anchor_main_seq   BIGINT,
  first_seq         BIGINT NOT NULL,
  last_seq          BIGINT NOT NULL,
  head_hash         TEXT NOT NULL,
  mode              TEXT NOT NULL CHECK (mode IN ('query', 'batch')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (last_seq >= first_seq)
);

CREATE INDEX IF NOT EXISTS idx_query_audit_anchor_range
  ON public.kernel_query_audit_anchors (tenant_id, first_seq, last_seq);
CREATE INDEX IF NOT EXISTS idx_query_audit_anchor_event
  ON public.kernel_query_audit_anchors (anchor_event_id);

DROP RULE IF EXISTS kernel_query_audit_anchors_no_update ON public.kernel_query_audit_anchors;
CREATE RULE kernel_query_audit_anchors_no_update AS ON UPDATE TO public.kernel_query_audit_anchors DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_query_audit_anchors_no_delete ON public.kernel_query_audit_anchors;
CREATE RULE kernel_query_audit_anchors_no_delete AS ON DELETE TO public.kernel_query_audit_anchors DO INSTEAD NOTHING;

-- 数据集连接复用 kernel_external_connections，补充 postgres 协议。
ALTER TABLE public.kernel_external_connections
  DROP CONSTRAINT IF EXISTS kernel_external_connections_protocol_chk;
ALTER TABLE public.kernel_external_connections
  ADD CONSTRAINT kernel_external_connections_protocol_chk
  CHECK (protocol IN ('http', 'modbus-tcp', 'postgres'));
