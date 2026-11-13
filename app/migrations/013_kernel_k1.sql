-- =============================================================================
-- 013_kernel_k1.sql
-- 治理内核 K1：内核表 + 形态 A 表 + 现有表补列。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块），
--     kernel_audit_events 的 append-only 用 RULE 实现（UPDATE/DELETE 变空操作）；
--   * 内核表不出现业务词汇（报销/发票/设备等），业务字段只进 scn_* 表或 payload。
-- =============================================================================

-- ---------- 现有表补列：运行发起人（止血项 2） ----------
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS initiated_by TEXT;
CREATE INDEX IF NOT EXISTS idx_wf_runs_initiator ON public.workflow_runs (initiated_by);

-- ---------- 内核：场景注册 / 开关 ----------
CREATE TABLE IF NOT EXISTS public.kernel_scenario_registry (
  scenario_key TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  kernel_api TEXT NOT NULL,
  primary_shape TEXT NOT NULL,
  shapes JSONB NOT NULL DEFAULT '[]'::jsonb,
  capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
  manifest JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_error TEXT,
  admitted_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.kernel_kill_switches (
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  reason TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (scope_type, scope_key)
);

-- ---------- 内核：执行实例 ----------
CREATE TABLE IF NOT EXISTS public.kernel_instances (
  id TEXT PRIMARY KEY,
  scenario_key TEXT NOT NULL,
  scenario_version TEXT NOT NULL,
  state TEXT NOT NULL,
  outcome TEXT,
  initiator_user_id TEXT,
  org_unit_id TEXT,
  definition_version TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kernel_instances_scenario ON public.kernel_instances (scenario_key, state);
CREATE INDEX IF NOT EXISTS idx_kernel_instances_initiator ON public.kernel_instances (initiator_user_id);
CREATE INDEX IF NOT EXISTS idx_kernel_instances_org ON public.kernel_instances (org_unit_id);

-- ---------- 内核：资源登记（AuthZ 统一判定用，业务表不直接参与判定） ----------
CREATE TABLE IF NOT EXISTS public.kernel_resources (
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  owner_user_id TEXT,
  org_unit_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (resource_type, resource_id)
);
CREATE INDEX IF NOT EXISTS idx_kernel_resources_owner ON public.kernel_resources (owner_user_id);
CREATE INDEX IF NOT EXISTS idx_kernel_resources_org ON public.kernel_resources (org_unit_id);

-- ---------- 内核：审批（形态 E 的事实源） ----------
CREATE TABLE IF NOT EXISTS public.kernel_approvals (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  step_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  prompt TEXT,
  assignee_user_id TEXT,
  assignee_rule TEXT,
  draft_version INTEGER NOT NULL DEFAULT 1,
  deadline_at TIMESTAMPTZ,
  timeout_action TEXT NOT NULL DEFAULT 'reject',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  decision_comment TEXT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  escalated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_approvals_run_node ON public.kernel_approvals (run_id, node_id);
CREATE INDEX IF NOT EXISTS idx_kernel_approvals_pending ON public.kernel_approvals (status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_kernel_approvals_assignee ON public.kernel_approvals (assignee_user_id, status);

-- ---------- 内核：审计事实账本（append-only + 哈希链） ----------
CREATE TABLE IF NOT EXISTS public.kernel_audit_events (
  id TEXT PRIMARY KEY,
  seq BIGSERIAL NOT NULL,
  scenario_key TEXT NOT NULL,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  resource_type TEXT,
  resource_id TEXT,
  instance_id TEXT,
  run_id TEXT,
  result TEXT NOT NULL DEFAULT 'success',
  payload JSONB,
  prev_hash TEXT,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_audit_scenario ON public.kernel_audit_events (scenario_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_audit_instance ON public.kernel_audit_events (instance_id, seq);
CREATE INDEX IF NOT EXISTS idx_kernel_audit_action ON public.kernel_audit_events (action, created_at DESC);

-- append-only：UPDATE / DELETE 一律变成空操作（无函数依赖，db:init 可重复执行）
DROP RULE IF EXISTS kernel_audit_events_no_update ON public.kernel_audit_events;
CREATE RULE kernel_audit_events_no_update AS ON UPDATE TO public.kernel_audit_events DO INSTEAD NOTHING;
DROP RULE IF EXISTS kernel_audit_events_no_delete ON public.kernel_audit_events;
CREATE RULE kernel_audit_events_no_delete AS ON DELETE TO public.kernel_audit_events DO INSTEAD NOTHING;

-- ---------- 内核：任务队列（至少一次 + 幂等键） ----------
CREATE TABLE IF NOT EXISTS public.kernel_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  idempotency_key TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'queued',
  run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  locked_by TEXT,
  locked_until TIMESTAMPTZ,
  last_error TEXT,
  instance_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
-- 幂等键的唯一性在 020 迁移里按租户域重建（同键允许出现在不同租户）
CREATE INDEX IF NOT EXISTS idx_kernel_jobs_idem ON public.kernel_jobs (kind, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_kernel_jobs_due ON public.kernel_jobs (status, run_at);
CREATE INDEX IF NOT EXISTS idx_kernel_jobs_instance ON public.kernel_jobs (instance_id);

-- ---------- 内核：配额（预扣 + 结算） ----------
CREATE TABLE IF NOT EXISTS public.kernel_quota_policies (
  id TEXT PRIMARY KEY,
  scenario_key TEXT NOT NULL,
  metric TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT '*',
  -- 列名避开 PostgreSQL 保留字 WINDOW
  window_kind TEXT NOT NULL,
  limit_amount NUMERIC NOT NULL,
  action TEXT NOT NULL DEFAULT 'reject',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_quota_policy_key
  ON public.kernel_quota_policies (scenario_key, metric, scope_type, scope_key, window_kind);

CREATE TABLE IF NOT EXISTS public.kernel_quota_usage (
  id TEXT PRIMARY KEY,
  policy_id TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  metric TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  reserved NUMERIC NOT NULL DEFAULT 0,
  consumed NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- 用量唯一性在 020 迁移里按租户域重建（同策略同作用域可被不同租户各自持有）
CREATE INDEX IF NOT EXISTS idx_kernel_quota_usage_key
  ON public.kernel_quota_usage (policy_id, scope_key, window_start);

-- ---------- 内核：缓存（按权限范围隔离，K2 形态 B 才开始使用） ----------
CREATE TABLE IF NOT EXISTS public.kernel_cache (
  cache_key TEXT PRIMARY KEY,
  key_path TEXT NOT NULL DEFAULT '',
  scenario_key TEXT NOT NULL,
  authz_scope TEXT NOT NULL,
  value JSONB NOT NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.kernel_cache ADD COLUMN IF NOT EXISTS key_path TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_kernel_cache_expires ON public.kernel_cache (expires_at);
CREATE INDEX IF NOT EXISTS idx_kernel_cache_path ON public.kernel_cache (scenario_key, key_path);

-- ---------- 内核：运行事件（持久化可观测，SSE 只是推送通道） ----------
CREATE TABLE IF NOT EXISTS public.kernel_run_events (
  id TEXT PRIMARY KEY,
  seq BIGSERIAL NOT NULL,
  scenario_key TEXT NOT NULL,
  instance_id TEXT,
  run_id TEXT,
  trace_id TEXT,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_run_events_instance ON public.kernel_run_events (instance_id, seq);
CREATE INDEX IF NOT EXISTS idx_kernel_run_events_run ON public.kernel_run_events (run_id, seq);

-- ---------- 形态 A：实例与工作流运行的映射 ----------
CREATE TABLE IF NOT EXISTS public.shape_a_runs (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shape_a_runs_instance_step ON public.shape_a_runs (instance_id, step_id);
CREATE INDEX IF NOT EXISTS idx_shape_a_runs_run ON public.shape_a_runs (run_id);

-- ---------- 内核：指标注册表（数据驱动，加指标不改代码） ----------
CREATE TABLE IF NOT EXISTS public.kernel_metric_registry (
  metric TEXT PRIMARY KEY,
  unit TEXT,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO public.kernel_metric_registry (metric, unit, description) VALUES
  ('runs', 'count', '场景实例数 / 运行次数'),
  ('approvals', 'count', '审批决定数'),
  ('amount_cents', 'cent', '金额（分）'),
  ('scan_bytes', 'byte', '数据库扫描字节数（形态 B）'),
  ('trial_count', 'count', '试算条目数（形态 F）'),
  ('event_count', 'count', '外部事件数（形态 D）'),
  ('llm_tokens', 'token', 'LLM token 数')
ON CONFLICT (metric) DO NOTHING;
