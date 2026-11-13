-- =============================================================================
-- 031_kernel_t5_completion.sql
-- 双轨收尾补齐（内核层，无行业词）：
--   1) 策略库表化：policy_defs / policy_rules / policy_change_log
--   2) 运行时表与历史表分离：kernel_instances(_history) / kernel_run_events(_history) + 透明视图
--   3) 验收指标埋点所需的策略变更日志（duration_ms）
--   4) 审批卡三列契约：payload JSONB（无 schema 变更，仅约定结构）
--   5) 安全回退：kernel_safe_reverts
--
-- 全部幂等，可被 `pnpm run db:init` 重复执行；不使用函数/触发器（db:init 不支持 $$ 块）。
-- =============================================================================

-- ---------- 1. 策略库（独立版本 + 生效范围） ----------
CREATE TABLE IF NOT EXISTS public.policy_defs (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  version INTEGER NOT NULL,
  scope_type TEXT NOT NULL DEFAULT 'global',
  scope_key TEXT NOT NULL DEFAULT '*',
  status TEXT NOT NULL DEFAULT 'active',
  default_decision TEXT NOT NULL DEFAULT 'reject',
  applies_when JSONB,
  safety_level TEXT NOT NULL DEFAULT 'medium',
  approver_role TEXT,
  description TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  checksum TEXT,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_defs_scope
  ON public.policy_defs (key, version, scope_type, scope_key);
CREATE INDEX IF NOT EXISTS idx_policy_defs_lookup
  ON public.policy_defs (key, version, status);

CREATE TABLE IF NOT EXISTS public.policy_rules (
  id TEXT PRIMARY KEY,
  policy_id TEXT NOT NULL REFERENCES public.policy_defs(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  field TEXT NOT NULL,
  op TEXT NOT NULL,
  value JSONB,
  severity TEXT NOT NULL DEFAULT 'hard',
  approver_role TEXT,
  message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_policy_rules_ordinal
  ON public.policy_rules (policy_id, ordinal);

CREATE TABLE IF NOT EXISTS public.policy_change_log (
  id TEXT PRIMARY KEY,
  policy_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  action TEXT NOT NULL,
  revision INTEGER NOT NULL,
  actor_id TEXT,
  before JSONB,
  after JSONB,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_policy_change_log_key
  ON public.policy_change_log (policy_key, version, created_at DESC);

-- ---------- 2. 运行时 / 历史分离 ----------
ALTER TABLE public.kernel_instances ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;
ALTER TABLE public.kernel_run_events ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.kernel_instances_history
  (LIKE public.kernel_instances INCLUDING DEFAULTS);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_instances_history_pk
  ON public.kernel_instances_history (id);
CREATE INDEX IF NOT EXISTS idx_kernel_instances_history_created
  ON public.kernel_instances_history (created_at DESC);

CREATE TABLE IF NOT EXISTS public.kernel_run_events_history
  (LIKE public.kernel_run_events INCLUDING DEFAULTS);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_run_events_history_pk
  ON public.kernel_run_events_history (id);
CREATE INDEX IF NOT EXISTS idx_kernel_run_events_history_instance
  ON public.kernel_run_events_history (instance_id, seq);

-- 查询侧透明：控制台/分析只读视图，调用方不感知在线/历史
CREATE OR REPLACE VIEW public.kernel_instances_all AS
  SELECT * FROM public.kernel_instances
  UNION ALL
  SELECT * FROM public.kernel_instances_history;

CREATE OR REPLACE VIEW public.kernel_run_events_all AS
  SELECT * FROM public.kernel_run_events
  UNION ALL
  SELECT * FROM public.kernel_run_events_history;

-- ---------- 5. 安全回退（回到安全值） ----------
CREATE TABLE IF NOT EXISTS public.kernel_safe_reverts (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  target TEXT NOT NULL,
  failed_step_id TEXT,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  output JSONB,
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_safe_reverts_instance_target
  ON public.kernel_safe_reverts (instance_id, target);
CREATE INDEX IF NOT EXISTS idx_kernel_safe_reverts_tenant
  ON public.kernel_safe_reverts (tenant_id, created_at DESC);
