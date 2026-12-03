-- =============================================================================
-- 048_kernel_reconciliation.sql
-- P3.3 通用对账：内部状态与外部账的定时比对。
--
-- 约定：
--   * 全部 CREATE TABLE / INDEX IF NOT EXISTS，可被 `pnpm run db:init` 重复执行；
--   * 不建函数 / 触发器 / dollar-quoting；
--   * 外部数据只引用 kernel_external_connections（http / modbus-tcp / postgres），
--     不出现任何具体 MES / ERP 的表名或字段名；
--   * 内部数据用「表 + 列 + 等值过滤」声明，不接收任意 SQL；
--   * 差异按 (task_id, fingerprint) 唯一，fingerprint 只由「任务 + 差异类别 + 比对键 +
--     字段」构成，因此同一差异跨轮次是同一行，值变化只更新内容，不产生重复行。
-- =============================================================================

-- ---------- 1. 对账任务 ----------
CREATE TABLE IF NOT EXISTS public.kernel_reconcile_tasks (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL DEFAULT 't-default',
  task_key             TEXT NOT NULL,
  name                 TEXT NOT NULL,
  description          TEXT,
  -- 内部数据声明：table / columns / tenant_column / filters / limit
  internal_source      JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- 外部数据声明：connection_ref / request / records_path / timeout_ms
  external_source      JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- 比对键：internal[] / external[] / trim / case_sensitive
  key_spec             JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- 字段映射：internal / external / type / tolerance / null_equals_empty
  field_mappings       JSONB NOT NULL DEFAULT '[]'::jsonb,
  cron_expr            TEXT NOT NULL DEFAULT '0 * * * *',
  timezone             TEXT NOT NULL DEFAULT 'UTC',
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  -- 单任务同时只跑一轮；保留字段便于后续扩展 allow 语义
  overlap_policy       TEXT NOT NULL DEFAULT 'skip',
  max_internal_rows    INTEGER NOT NULL DEFAULT 5000,
  max_external_rows    INTEGER NOT NULL DEFAULT 5000,
  max_diffs            INTEGER NOT NULL DEFAULT 5000,
  next_run_at          TIMESTAMPTZ,
  last_run_at          TIMESTAMPTZ,
  last_run_id          TEXT,
  last_status          TEXT,
  last_error           TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  created_by           TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_reconcile_tasks_tenant_key
  ON public.kernel_reconcile_tasks (tenant_id, task_key);
CREATE INDEX IF NOT EXISTS idx_reconcile_tasks_due
  ON public.kernel_reconcile_tasks (tenant_id, enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_reconcile_tasks_status
  ON public.kernel_reconcile_tasks (tenant_id, last_status, updated_at DESC);

-- ---------- 2. 每轮执行记录 ----------
CREATE TABLE IF NOT EXISTS public.kernel_reconcile_runs (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL DEFAULT 't-default',
  task_id                  TEXT NOT NULL,
  task_key                 TEXT NOT NULL,
  trigger                  TEXT NOT NULL DEFAULT 'schedule', -- schedule | manual
  status                   TEXT NOT NULL DEFAULT 'running',  -- running | succeeded | failed | skipped
  started_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at              TIMESTAMPTZ,
  internal_rows            INTEGER NOT NULL DEFAULT 0,
  external_rows            INTEGER NOT NULL DEFAULT 0,
  internal_keys            INTEGER NOT NULL DEFAULT 0,
  external_keys            INTEGER NOT NULL DEFAULT 0,
  internal_only            INTEGER NOT NULL DEFAULT 0,
  external_only            INTEGER NOT NULL DEFAULT 0,
  field_mismatch           INTEGER NOT NULL DEFAULT 0,
  diff_total               INTEGER NOT NULL DEFAULT 0,
  duplicate_internal_keys  INTEGER NOT NULL DEFAULT 0,
  duplicate_external_keys  INTEGER NOT NULL DEFAULT 0,
  invalid_internal_keys    INTEGER NOT NULL DEFAULT 0,
  invalid_external_keys    INTEGER NOT NULL DEFAULT 0,
  new_diffs                INTEGER NOT NULL DEFAULT 0,
  updated_diffs            INTEGER NOT NULL DEFAULT 0,
  reopened_diffs           INTEGER NOT NULL DEFAULT 0,
  auto_resolved_diffs      INTEGER NOT NULL DEFAULT 0,
  truncated                BOOLEAN NOT NULL DEFAULT FALSE,
  error                    TEXT,
  detail                   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reconcile_runs_task
  ON public.kernel_reconcile_runs (tenant_id, task_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_reconcile_runs_status
  ON public.kernel_reconcile_runs (tenant_id, status, started_at DESC);

-- ---------- 3. 差异清单（跨轮次收敛到同一行） ----------
CREATE TABLE IF NOT EXISTS public.kernel_reconcile_diffs (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  task_id         TEXT NOT NULL,
  task_key        TEXT NOT NULL,
  -- 稳定指纹：sha256(task_id|kind|match_key|field)，不含值
  fingerprint     TEXT NOT NULL,
  kind            TEXT NOT NULL, -- internal_only | external_only | field_mismatch
  match_key       TEXT NOT NULL,
  field           TEXT,
  internal_value  JSONB,
  external_value  JSONB,
  -- open | acknowledged | accepted_internal | accepted_external | ignored | resolved
  status          TEXT NOT NULL DEFAULT 'open',
  first_run_id    TEXT,
  last_run_id     TEXT,
  first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  occurrences     INTEGER NOT NULL DEFAULT 1,
  resolved_at     TIMESTAMPTZ,
  resolved_by     TEXT,
  resolution_note TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_reconcile_diffs_task_fingerprint
  ON public.kernel_reconcile_diffs (task_id, fingerprint);
CREATE INDEX IF NOT EXISTS idx_reconcile_diffs_task_status
  ON public.kernel_reconcile_diffs (tenant_id, task_id, status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_reconcile_diffs_tenant_kind
  ON public.kernel_reconcile_diffs (tenant_id, kind, last_seen_at DESC);

-- ---------- 4. 人工处置留痕（append-only） ----------
CREATE TABLE IF NOT EXISTS public.kernel_reconcile_diff_actions (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL DEFAULT 't-default',
  diff_id     TEXT NOT NULL,
  task_id     TEXT NOT NULL,
  action      TEXT NOT NULL, -- acknowledge | accept_internal | accept_external | ignore | resolve | reopen
  from_status TEXT,
  to_status   TEXT NOT NULL,
  note        TEXT,
  actor_id    TEXT,
  actor_role  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reconcile_diff_actions_diff
  ON public.kernel_reconcile_diff_actions (tenant_id, diff_id, created_at DESC);

DROP RULE IF EXISTS kernel_reconcile_diff_actions_no_update ON public.kernel_reconcile_diff_actions;
CREATE RULE kernel_reconcile_diff_actions_no_update AS
  ON UPDATE TO public.kernel_reconcile_diff_actions DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_reconcile_diff_actions_no_delete ON public.kernel_reconcile_diff_actions;
CREATE RULE kernel_reconcile_diff_actions_no_delete AS
  ON DELETE TO public.kernel_reconcile_diff_actions DO INSTEAD NOTHING;
