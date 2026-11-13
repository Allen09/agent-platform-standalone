-- =============================================================================
-- 032_kernel_policy_expression_alerts.sql
-- 治理缺口补齐（内核层，无行业词）：
--   1) 策略规则表达力：受限条件树（and/or/not + 时间窗/频率聚合）存库
--   2) 策略变更单 + 修订内容 + 灰度放量（revision 级共存）
--   3) 告警阈值按租户配置 + 触发/恢复留痕
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不使用函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 不新增「影子计数表」：时间窗/频率聚合只读既有事实表
--     （kernel_instances / kernel_audit_events）。
-- =============================================================================

-- ---------- 1. 条件树（受限结构，不允许任意代码） ----------
ALTER TABLE public.policy_defs ADD COLUMN IF NOT EXISTS condition JSONB;
-- active_revision：当前对「未被灰度覆盖」流量生效的修订号；revision 仍是最新修订号
ALTER TABLE public.policy_defs ADD COLUMN IF NOT EXISTS active_revision INTEGER;
UPDATE public.policy_defs SET active_revision = revision WHERE active_revision IS NULL;

-- ---------- 2. 修订内容（灰度期间新旧修订需要共存） ----------
CREATE TABLE IF NOT EXISTS public.policy_revisions (
  policy_id TEXT NOT NULL,
  policy_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  -- active / superseded / gated / rolled_back
  status TEXT NOT NULL DEFAULT 'active',
  snapshot JSONB NOT NULL,
  checksum TEXT NOT NULL,
  change_id TEXT,
  applied_at TIMESTAMPTZ,
  superseded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (policy_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_policy_revisions_lookup
  ON public.policy_revisions (policy_key, version, scope_type, scope_key, revision DESC);

-- ---------- 3. 策略变更单（提交 → 审批 → 生效） ----------
CREATE TABLE IF NOT EXISTS public.kernel_policy_change_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  policy_id TEXT,
  policy_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  -- upsert / rollback
  change_type TEXT NOT NULL DEFAULT 'upsert',
  base_revision INTEGER NOT NULL,
  proposed_revision INTEGER NOT NULL,
  proposed JSONB NOT NULL,
  proposed_checksum TEXT NOT NULL,
  target_revision INTEGER,
  -- pending / approved / rejected / cancelled
  status TEXT NOT NULL DEFAULT 'pending',
  approval_version INTEGER NOT NULL DEFAULT 1,
  requested_by TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  assignee_user_id TEXT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  decision_comment TEXT,
  applied_at TIMESTAMPTZ,
  applied_revision INTEGER,
  -- immediate / percent / tenant
  rollout_mode TEXT NOT NULL DEFAULT 'immediate',
  rollout_percent INTEGER NOT NULL DEFAULT 0,
  rollout_tenant_id TEXT,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_kernel_policy_changes_pending
  ON public.kernel_policy_change_requests (tenant_id, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_policy_changes_scope
  ON public.kernel_policy_change_requests (policy_key, version, scope_type, scope_key, requested_at DESC);

-- ---------- 4. 策略灰度放量 ----------
CREATE TABLE IF NOT EXISTS public.kernel_policy_rollouts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  change_id TEXT NOT NULL,
  policy_id TEXT NOT NULL,
  policy_key TEXT NOT NULL,
  version INTEGER NOT NULL,
  scope_type TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  from_revision INTEGER NOT NULL,
  to_revision INTEGER NOT NULL,
  -- tenant / percent
  mode TEXT NOT NULL,
  percent INTEGER NOT NULL DEFAULT 0,
  target_tenant_id TEXT,
  -- running / paused / completed / rolled_back
  status TEXT NOT NULL DEFAULT 'running',
  paused_at TIMESTAMPTZ,
  pause_reason TEXT,
  rolled_back_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- 同一策略同一时刻只允许一个活动灰度，避免「两条放量规则叠加」导致口径不可解释
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_policy_rollouts_active
  ON public.kernel_policy_rollouts (policy_id)
  WHERE status IN ('running', 'paused');
CREATE INDEX IF NOT EXISTS idx_kernel_policy_rollouts_policy
  ON public.kernel_policy_rollouts (policy_key, version, created_at DESC);

-- ---------- 5. 告警阈值（按租户覆盖；缺省值在代码里，作为兜底） ----------
CREATE TABLE IF NOT EXISTS public.kernel_alert_thresholds (
  tenant_id TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  threshold NUMERIC NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  cooldown_seconds INTEGER NOT NULL DEFAULT 600,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, alert_key)
);

-- ---------- 6. 告警触发 / 恢复事件（去重与留痕的事实源） ----------
CREATE TABLE IF NOT EXISTS public.kernel_alert_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  alert_key TEXT NOT NULL,
  -- firing / resolved
  state TEXT NOT NULL,
  value NUMERIC,
  threshold NUMERIC,
  message TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  notified BOOLEAN NOT NULL DEFAULT FALSE,
  suppressed BOOLEAN NOT NULL DEFAULT FALSE,
  notify_event_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_alert_events_tenant
  ON public.kernel_alert_events (tenant_id, alert_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_alert_events_state
  ON public.kernel_alert_events (tenant_id, state, created_at DESC);
