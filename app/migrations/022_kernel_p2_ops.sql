-- =============================================================================
-- 022_kernel_p2_ops.sql
-- P2 运维能力：租户级事件订阅管理。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 订阅是「租户对场景的外部事件接收范围」：
--       - 场景包在 pack.subscriptions 声明默认订阅（发版决定）；
--       - 本表记录租户级覆盖：enabled=TRUE 增订、enabled=FALSE 退订；
--       - 未出现在「默认 ∪ 增订 − 退订」中的事件，投递仍按原语义拒绝。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_event_subscriptions (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  event_key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, scenario_key, event_key)
);

CREATE INDEX IF NOT EXISTS idx_kernel_event_subscriptions_scenario
  ON public.kernel_event_subscriptions (scenario_key, event_key, enabled);

CREATE INDEX IF NOT EXISTS idx_kernel_event_subscriptions_tenant
  ON public.kernel_event_subscriptions (tenant_id, scenario_key);
