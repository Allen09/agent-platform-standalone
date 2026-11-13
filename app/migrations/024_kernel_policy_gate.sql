-- =============================================================================
-- 024_kernel_policy_gate.sql
-- P0-1 策略闸门：审计聚合所需的索引（表结构复用 kernel_audit_events）。
--
-- 闸门本身不新增表：每次求值写一条 action='policy.gated' 的审计事件，
-- payload 里带 gate / policy_key / decision / hits / constraint_note，
-- 聚合接口按 (tenant_id, action, created_at) 统计命中率与拒绝原因。
--
-- 约定：幂等、可被 db:init 重复执行；不使用 $$ 块。
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_kernel_audit_action
  ON public.kernel_audit_events (action, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_audit_tenant_action
  ON public.kernel_audit_events (tenant_id, action, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_audit_tenant_scenario
  ON public.kernel_audit_events (tenant_id, scenario_key, created_at DESC);
