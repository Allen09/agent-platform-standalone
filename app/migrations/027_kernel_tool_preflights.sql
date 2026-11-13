-- =============================================================================
-- 027_kernel_tool_preflights.sql
-- P0-4 预演契约：高危 / 写工具执行前的预演结果留痕。
--
-- 设计要点：
--   - 预演结果按「租户 + 场景 + 工具 + 入参摘要 + 实例」定位，有时效；
--   - 执行前必须存在未过期的 succeeded 预演，否则拒绝执行（不回退成跳过）；
--   - 预期影响 / 差异 / 风险项 / 指纹结构化落库，审批卡可直接引用；
--   - 全部按 tenant_id 硬隔离，内核代码不出现任何行业词。
--
-- 幂等、可被 db:init 重复执行；不使用 $$ 块。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_tool_preflights (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_digest TEXT NOT NULL,
  instance_id TEXT,
  status TEXT NOT NULL DEFAULT 'succeeded',
  expected JSONB,
  diff JSONB NOT NULL DEFAULT '[]'::jsonb,
  risks JSONB NOT NULL DEFAULT '[]'::jsonb,
  fingerprint TEXT,
  error_code TEXT,
  error TEXT,
  expires_at TIMESTAMPTZ,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kernel_tool_preflights_lookup
  ON public.kernel_tool_preflights (tenant_id, scenario_key, tool, args_digest, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_tool_preflights_instance
  ON public.kernel_tool_preflights (tenant_id, instance_id, created_at DESC);
