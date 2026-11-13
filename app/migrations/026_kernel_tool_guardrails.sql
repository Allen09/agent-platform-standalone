-- =============================================================================
-- 026_kernel_tool_guardrails.sql
-- P0-3 执行护栏：工具级幂等 / 速率窗口 / 熔断状态。
--
-- 设计要点：
--   - 幂等以「租户 + 场景 + 工具 + 业务键」为唯一键，首次结果回放给重复调用；
--   - 速率窗口按固定窗口计数，窗口键由内核计算后落库，避免应用侧时钟漂移；
--   - 熔断状态按工具维度持久化，closed / open / half_open 三态；
--   - 全部按 tenant_id 硬隔离，内核代码不出现任何行业词。
--
-- 幂等、可被 db:init 重复执行；不使用 $$ 块。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_tool_calls (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  tool TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  instance_id TEXT,
  outcome JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, scenario_key, tool, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_kernel_tool_calls_instance
  ON public.kernel_tool_calls (tenant_id, instance_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_tool_calls_status
  ON public.kernel_tool_calls (tenant_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.kernel_tool_rate_windows (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  tool TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, scenario_key, tool, window_start)
);

CREATE INDEX IF NOT EXISTS idx_kernel_tool_rate_windows_start
  ON public.kernel_tool_rate_windows (window_start);

CREATE TABLE IF NOT EXISTS public.kernel_tool_breakers (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  tool TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'closed',
  failure_count INTEGER NOT NULL DEFAULT 0,
  opened_at TIMESTAMPTZ,
  next_probe_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, scenario_key, tool)
);

CREATE INDEX IF NOT EXISTS idx_kernel_tool_breakers_state
  ON public.kernel_tool_breakers (tenant_id, state);
