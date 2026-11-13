-- =============================================================================
-- 018_kernel_k4_shape_c.sql
-- 形态 C（长事务 / Saga）的补偿事实表：补偿计划 + 逐步状态。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 只记录治理事实（计划、幂等键、尝试次数、终止原因），不存业务字段。
-- =============================================================================

-- ---------- 形态 C：一次补偿计划 = 一行 ----------
CREATE TABLE IF NOT EXISTS public.shape_c_compensations (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  -- 触发原因（forward_failed / manual / operator ...）
  reason TEXT,
  trigger TEXT,
  -- running / completed / failed / approval_pending
  status TEXT NOT NULL DEFAULT 'running',
  -- completed / step_failed / nothing_to_compensate ...
  stop_reason TEXT,
  error TEXT,
  -- 补偿失败转人工时，形态 E 生成的待办 id
  approval_id TEXT,
  -- 正向步骤序（用于重放与对账）
  forward_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_shape_c_compensations_instance
  ON public.shape_c_compensations (instance_id, started_at DESC);

-- ---------- 形态 C：反向计划中的一步 = 一行 ----------
CREATE TABLE IF NOT EXISTS public.shape_c_steps (
  id TEXT PRIMARY KEY,
  compensation_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  -- 反向计划中的执行序号（1 开始）
  seq INTEGER NOT NULL,
  forward_step_id TEXT NOT NULL,
  handler TEXT NOT NULL,
  -- 幂等键：instance + forwardStepId，重复补偿不会重复回滚
  idempotency_key TEXT NOT NULL,
  -- pending / running / succeeded / skipped / failed
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  -- query-before-compensate 的真实状态快照
  probe_result JSONB,
  forward_input JSONB NOT NULL DEFAULT '{}'::jsonb,
  output JSONB,
  error TEXT,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shape_c_steps_idempotency
  ON public.shape_c_steps (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_shape_c_steps_compensation
  ON public.shape_c_steps (compensation_id, seq);
CREATE INDEX IF NOT EXISTS idx_shape_c_steps_instance
  ON public.shape_c_steps (instance_id, created_at DESC);
