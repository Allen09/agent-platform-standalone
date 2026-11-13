-- =============================================================================
-- 025_kernel_proposals.sql
-- P0-2 行动提议对象：提议实体 + 修正链 + 事件流水。
--
-- 设计要点：
--   - 提议是一等公民：内容 / 摘要 / 策略判定 / 审批 / 实例 全部可追溯；
--   - parent_id + revision 记录「被拒后按策略反馈修正再提交」的链；
--   - 事件流水 append-only，用于回放与审计对账；
--   - 全部按 tenant_id 硬隔离。
--
-- 幂等、可被 db:init 重复执行；不使用 $$ 块。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_proposals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  scenario_version TEXT,
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  intent TEXT NOT NULL,
  tool TEXT,
  params JSONB NOT NULL DEFAULT '{}',
  content JSONB NOT NULL DEFAULT '{}',
  reasoning TEXT,
  digest TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  revision INTEGER NOT NULL DEFAULT 0,
  parent_id TEXT,
  policy_key TEXT,
  policy_version INTEGER,
  policy_decision TEXT,
  arbitration JSONB,
  instance_id TEXT,
  approval_id TEXT,
  last_error TEXT,
  submitted_at TIMESTAMPTZ,
  arbitrated_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  reverted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kernel_proposals_tenant_scenario
  ON public.kernel_proposals (tenant_id, scenario_key, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_proposals_tenant_status
  ON public.kernel_proposals (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_proposals_instance
  ON public.kernel_proposals (instance_id);

CREATE INDEX IF NOT EXISTS idx_kernel_proposals_parent
  ON public.kernel_proposals (parent_id);

CREATE TABLE IF NOT EXISTS public.kernel_proposal_events (
  id BIGSERIAL PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  payload JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kernel_proposal_events_proposal
  ON public.kernel_proposal_events (tenant_id, proposal_id, id);

CREATE INDEX IF NOT EXISTS idx_kernel_proposal_events_type
  ON public.kernel_proposal_events (tenant_id, type, created_at DESC);
