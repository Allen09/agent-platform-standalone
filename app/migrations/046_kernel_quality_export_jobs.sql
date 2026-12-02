-- =============================================================================
-- 046_kernel_quality_export_jobs.sql
-- 质量闭环导出：大导出改为分片 job，小导出仍走同步路径。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器；
--   * job 只存游标与进度，正文按 shard 顺序追加；最终 sha256 由 shard 拼接复核。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_quality_export_jobs (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL DEFAULT 't-default',
  schema_version       INTEGER NOT NULL DEFAULT 1,
  selector             JSONB NOT NULL,
  purpose              TEXT NOT NULL,
  requested_by         TEXT NOT NULL,
  generated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status               TEXT NOT NULL DEFAULT 'queued',
  total_rows           INTEGER NOT NULL DEFAULT 0,
  processed_rows       INTEGER NOT NULL DEFAULT 0,
  shard_count          INTEGER NOT NULL DEFAULT 0,
  chunk_size           INTEGER NOT NULL DEFAULT 500,
  cursor               JSONB,
  content_sha256       TEXT,
  redaction_unresolved INTEGER NOT NULL DEFAULT 0,
  redaction_rules      JSONB NOT NULL DEFAULT '[]'::jsonb,
  strict               BOOLEAN NOT NULL DEFAULT TRUE,
  error                TEXT,
  attempts             INTEGER NOT NULL DEFAULT 0,
  locked_by            TEXT,
  lease_until          TIMESTAMPTZ,
  started_at           TIMESTAMPTZ,
  finished_at          TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_quality_export_jobs_status
  ON public.kernel_quality_export_jobs (status, lease_until, created_at);
CREATE INDEX IF NOT EXISTS idx_quality_export_jobs_tenant
  ON public.kernel_quality_export_jobs (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.kernel_quality_export_shards (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL DEFAULT 't-default',
  job_id         TEXT NOT NULL,
  shard_index    INTEGER NOT NULL,
  row_start      INTEGER NOT NULL,
  row_count      INTEGER NOT NULL,
  content        TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_quality_export_shards_job_index
  ON public.kernel_quality_export_shards (job_id, shard_index);
CREATE INDEX IF NOT EXISTS idx_quality_export_shards_job
  ON public.kernel_quality_export_shards (job_id, shard_index);
