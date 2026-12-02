-- =============================================================================
-- 045_kernel_quality_loop.sql
-- P4 质量闭环：评测集版本化、回归运行、发布闸门、线上反馈、人工标注、badcase 与脱敏导出。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 按分号切分），冻结/append-only 一律用 RULE；
--   * 高频反馈不逐条写主审计链：kernel_feedback_anchors 记录批锚点，
--     主链只写一条 data.feedback_anchored（由应用层负责）。
-- =============================================================================

-- ---------- 1. 评测集：集合头 / 不可变版本 / 冻结用例 ----------
CREATE TABLE IF NOT EXISTS public.kernel_eval_sets (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  set_key         TEXT NOT NULL,
  name            TEXT NOT NULL,
  description     TEXT,
  target_type     TEXT NOT NULL,
  target_key      TEXT,
  status          TEXT NOT NULL DEFAULT 'active',
  current_version INTEGER,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_eval_sets_key
  ON public.kernel_eval_sets (tenant_id, set_key);
CREATE INDEX IF NOT EXISTS idx_eval_sets_target
  ON public.kernel_eval_sets (tenant_id, target_type, target_key);

CREATE TABLE IF NOT EXISTS public.kernel_eval_set_versions (
  id              TEXT PRIMARY KEY,
  set_id          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  version         INTEGER NOT NULL,
  case_count      INTEGER NOT NULL,
  content_hash    TEXT NOT NULL,
  note            TEXT,
  frozen_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by      TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_eval_set_versions
  ON public.kernel_eval_set_versions (set_id, version);

CREATE TABLE IF NOT EXISTS public.kernel_eval_cases (
  id              TEXT PRIMARY KEY,
  set_id          TEXT NOT NULL,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  version         INTEGER NOT NULL,
  case_key        TEXT NOT NULL,
  input           JSONB NOT NULL DEFAULT '{}'::jsonb,
  expected        JSONB NOT NULL DEFAULT '{}'::jsonb,
  assertions      JSONB NOT NULL DEFAULT '[]'::jsonb,
  weight          NUMERIC NOT NULL DEFAULT 1,
  severity        TEXT NOT NULL DEFAULT 'normal',
  tags            TEXT[] NOT NULL DEFAULT '{}',
  source          TEXT NOT NULL DEFAULT 'manual',
  source_ref      TEXT,
  sensitivity     TEXT NOT NULL DEFAULT 'internal',
  content_hash    TEXT NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_eval_cases_version_key
  ON public.kernel_eval_cases (set_id, version, case_key);
CREATE INDEX IF NOT EXISTS idx_eval_cases_version
  ON public.kernel_eval_cases (set_id, version);
CREATE INDEX IF NOT EXISTS idx_eval_cases_source
  ON public.kernel_eval_cases (tenant_id, source_ref);

-- 冻结版本不可改：任何 UPDATE/DELETE 都变成空操作
DROP RULE IF EXISTS kernel_eval_set_versions_no_update ON public.kernel_eval_set_versions;
CREATE RULE kernel_eval_set_versions_no_update AS ON UPDATE TO public.kernel_eval_set_versions DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_eval_set_versions_no_delete ON public.kernel_eval_set_versions;
CREATE RULE kernel_eval_set_versions_no_delete AS ON DELETE TO public.kernel_eval_set_versions DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_eval_cases_no_update ON public.kernel_eval_cases;
CREATE RULE kernel_eval_cases_no_update AS ON UPDATE TO public.kernel_eval_cases DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_eval_cases_no_delete ON public.kernel_eval_cases;
CREATE RULE kernel_eval_cases_no_delete AS ON DELETE TO public.kernel_eval_cases DO INSTEAD NOTHING;

-- ---------- 2. 回归运行 ----------
CREATE TABLE IF NOT EXISTS public.kernel_eval_runs (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL DEFAULT 't-default',
  trigger_kind      TEXT NOT NULL DEFAULT 'manual',
  target_type       TEXT NOT NULL,
  target_key        TEXT NOT NULL,
  candidate_version TEXT,
  baseline_version  TEXT,
  set_id            TEXT NOT NULL,
  set_key           TEXT NOT NULL DEFAULT '',
  set_version       INTEGER NOT NULL,
  baseline_run_id   TEXT,
  status            TEXT NOT NULL DEFAULT 'queued',
  total             INTEGER NOT NULL DEFAULT 0,
  passed            INTEGER NOT NULL DEFAULT 0,
  failed            INTEGER NOT NULL DEFAULT 0,
  errored           INTEGER NOT NULL DEFAULT 0,
  skipped           INTEGER NOT NULL DEFAULT 0,
  stale             INTEGER NOT NULL DEFAULT 0,
  blocker_failed    INTEGER NOT NULL DEFAULT 0,
  regressions       INTEGER NOT NULL DEFAULT 0,
  improvements      INTEGER NOT NULL DEFAULT 0,
  score             NUMERIC,
  gate_decision     TEXT,
  cost_units        NUMERIC NOT NULL DEFAULT 0,
  trace_id          TEXT,
  idempotency_key   TEXT,
  last_error        TEXT,
  requested_by      TEXT,
  started_at        TIMESTAMPTZ,
  finished_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_eval_runs_idem
  ON public.kernel_eval_runs (tenant_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_eval_runs_target
  ON public.kernel_eval_runs (tenant_id, target_type, target_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_runs_status
  ON public.kernel_eval_runs (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.kernel_eval_case_results (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL DEFAULT 't-default',
  run_id     TEXT NOT NULL,
  case_id    TEXT NOT NULL,
  case_key   TEXT NOT NULL,
  verdict    TEXT NOT NULL,
  score      NUMERIC,
  severity   TEXT NOT NULL DEFAULT 'normal',
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb,
  latency_ms INTEGER,
  cost_units NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_eval_case_results
  ON public.kernel_eval_case_results (run_id, case_key);
CREATE INDEX IF NOT EXISTS idx_eval_case_results_run
  ON public.kernel_eval_case_results (run_id, verdict);

-- ---------- 3. 发布质量闸门 ----------
CREATE TABLE IF NOT EXISTS public.kernel_quality_gates (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL DEFAULT 't-default',
  target_type      TEXT NOT NULL,
  target_key       TEXT NOT NULL,
  required_sets    JSONB NOT NULL DEFAULT '[]'::jsonb,
  min_pass_rate    NUMERIC NOT NULL DEFAULT 0.95,
  max_regressions  INTEGER NOT NULL DEFAULT 0,
  max_error_rate   NUMERIC NOT NULL DEFAULT 0.02,
  mode             TEXT NOT NULL DEFAULT 'report',
  ttl_minutes      INTEGER NOT NULL DEFAULT 1440,
  enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by       TEXT,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_quality_gates_target
  ON public.kernel_quality_gates (tenant_id, target_type, target_key);

-- ---------- 4. 线上反馈（单信号表 + 隔离原文 + 批锚点） ----------
CREATE TABLE IF NOT EXISTS public.kernel_feedback (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL DEFAULT 't-default',
  user_id        TEXT,
  kind           TEXT NOT NULL,
  rating         TEXT,
  target_type    TEXT NOT NULL,
  target_id      TEXT NOT NULL,
  session_id     TEXT,
  message_id     TEXT,
  instance_id    TEXT,
  run_id         TEXT,
  scenario_key   TEXT,
  agent_id       TEXT,
  model          TEXT,
  prompt_version TEXT,
  reason_code    TEXT,
  comment        TEXT,
  citation_ref   TEXT,
  payload        JSONB NOT NULL DEFAULT '{}'::jsonb,
  input_hash     TEXT,
  output_hash    TEXT,
  snapshot_ref   TEXT,
  sensitivity    TEXT NOT NULL DEFAULT 'internal',
  status         TEXT NOT NULL DEFAULT 'open',
  anchored_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  withdrawn_at   TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_feedback_signal
  ON public.kernel_feedback (tenant_id, user_id, target_type, target_id, kind)
  WHERE withdrawn_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_feedback_queue
  ON public.kernel_feedback (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_anchor
  ON public.kernel_feedback (tenant_id, anchored_at, created_at);

CREATE TABLE IF NOT EXISTS public.kernel_feedback_snapshots (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL DEFAULT 't-default',
  feedback_id TEXT NOT NULL,
  input_text  TEXT,
  output_text TEXT,
  context     JSONB,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_feedback_snapshots_feedback
  ON public.kernel_feedback_snapshots (feedback_id);
CREATE INDEX IF NOT EXISTS idx_feedback_snapshots_expires
  ON public.kernel_feedback_snapshots (expires_at);

CREATE TABLE IF NOT EXISTS public.kernel_feedback_anchors (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL DEFAULT 't-default',
  from_id    TEXT NOT NULL,
  to_id      TEXT NOT NULL,
  from_at    TIMESTAMPTZ NOT NULL,
  to_at      TIMESTAMPTZ NOT NULL,
  feedback_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  item_count INTEGER NOT NULL,
  head_hash  TEXT NOT NULL,
  anchored_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_feedback_anchors_tenant
  ON public.kernel_feedback_anchors (tenant_id, anchored_at);

DROP RULE IF EXISTS kernel_feedback_anchors_no_update ON public.kernel_feedback_anchors;
CREATE RULE kernel_feedback_anchors_no_update AS ON UPDATE TO public.kernel_feedback_anchors DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_feedback_anchors_no_delete ON public.kernel_feedback_anchors;
CREATE RULE kernel_feedback_anchors_no_delete AS ON DELETE TO public.kernel_feedback_anchors DO INSTEAD NOTHING;

-- ---------- 5. 人工标注队列 ----------
CREATE TABLE IF NOT EXISTS public.kernel_annotation_tasks (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL DEFAULT 't-default',
  feedback_id   TEXT,
  eval_case_id  TEXT,
  badcase_id    TEXT,
  status        TEXT NOT NULL DEFAULT 'pending',
  priority      TEXT NOT NULL DEFAULT 'normal',
  assignee      TEXT,
  labels        JSONB NOT NULL DEFAULT '[]'::jsonb,
  root_cause    TEXT,
  note          TEXT,
  review_status TEXT NOT NULL DEFAULT 'none',
  reviewer_id   TEXT,
  review_note   TEXT,
  deadline_at   TIMESTAMPTZ,
  claimed_at    TIMESTAMPTZ,
  labeled_at    TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_annotation_feedback
  ON public.kernel_annotation_tasks (tenant_id, feedback_id)
  WHERE feedback_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_annotation_queue
  ON public.kernel_annotation_tasks (tenant_id, status, priority, created_at);

-- ---------- 6. badcase ----------
CREATE TABLE IF NOT EXISTS public.kernel_badcases (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL DEFAULT 't-default',
  source               TEXT NOT NULL,
  source_ref           TEXT,
  target_type          TEXT NOT NULL,
  target_key           TEXT NOT NULL,
  target_version       TEXT,
  severity             TEXT NOT NULL DEFAULT 'normal',
  root_cause           TEXT,
  status               TEXT NOT NULL DEFAULT 'open',
  owner                TEXT,
  linked_eval_case_id  TEXT,
  tags                 TEXT[] NOT NULL DEFAULT '{}',
  summary              TEXT,
  created_by           TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at            TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_badcases_status
  ON public.kernel_badcases (tenant_id, status, severity, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_badcases_source
  ON public.kernel_badcases (tenant_id, source, source_ref);

-- ---------- 7. 导出留痕 ----------
CREATE TABLE IF NOT EXISTS public.kernel_quality_exports (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL DEFAULT 't-default',
  schema_version           INTEGER NOT NULL DEFAULT 1,
  selector                 JSONB NOT NULL,
  row_count                INTEGER NOT NULL,
  content_sha256           TEXT NOT NULL,
  redaction_policy_version TEXT NOT NULL,
  purpose                  TEXT NOT NULL,
  requested_by             TEXT NOT NULL,
  generated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_quality_exports_tenant
  ON public.kernel_quality_exports (tenant_id, created_at DESC);

-- ---------- 8. 指标与保留默认值 ----------
INSERT INTO public.kernel_metric_registry (metric, unit, description) VALUES
  ('eval_cases', 'count', '质量回归执行的评测用例数')
ON CONFLICT (metric) DO NOTHING;

INSERT INTO public.kernel_retention_defaults (resource_type, retain_days, action) VALUES
  ('feedback',        365, 'delete'),
  ('annotations',     365, 'delete'),
  ('badcases',        365, 'archive'),
  ('eval_runs',       365, 'archive'),
  ('quality_exports', 365, 'archive')
ON CONFLICT (resource_type) DO NOTHING;
