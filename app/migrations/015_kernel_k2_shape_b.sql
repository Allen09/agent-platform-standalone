-- =============================================================================
-- 015_kernel_k2_shape_b.sql
-- 形态 B（有界自主循环）的执行事实表：会话 + 逐轮动作。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 只记录治理事实（预算、轮次、终止原因、动作摘要），不存业务字段。
-- =============================================================================

-- ---------- 形态 B：一次有界循环 = 一行会话 ----------
CREATE TABLE IF NOT EXISTS public.shape_b_sessions (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  -- completed / step_limit / tool_call_limit / timeout / budget_limit /
  -- no_progress / loop_detected / denied / approval_pending / failed
  stop_reason TEXT,
  budget JSONB NOT NULL DEFAULT '{}'::jsonb,
  steps INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  cost_units NUMERIC NOT NULL DEFAULT 0,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_shape_b_sessions_instance
  ON public.shape_b_sessions (instance_id, started_at DESC);

-- ---------- 形态 B：每一轮决策 / 工具调用一行（执行详情视图的数据源） ----------
CREATE TABLE IF NOT EXISTS public.shape_b_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  -- tool / finish / wait_approval / fail / stop
  action TEXT NOT NULL,
  tool_name TEXT,
  args_digest TEXT,
  result_digest TEXT,
  -- allowed / denied / completed / waiting_approval / failed / stopped
  decision TEXT NOT NULL,
  stop_reason TEXT,
  duration_ms INTEGER,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_shape_b_turns_session_turn
  ON public.shape_b_turns (session_id, turn);
CREATE INDEX IF NOT EXISTS idx_shape_b_turns_instance
  ON public.shape_b_turns (instance_id, created_at DESC);
