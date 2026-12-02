-- =============================================================================
-- 043_kernel_task_planner.sql
-- P3.2 显式任务规划器：计划运行事实 + 逐步执行事实。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 按分号切分）；
--   * 只记录治理事实（计划结构、尝试/重规划次数、逐步用量与终止原因），
--     不存业务表内容；完整审计仍写 kernel_audit_events。
-- =============================================================================

-- ---------- 一次计划运行 = 一行 ----------
CREATE TABLE IF NOT EXISTS public.kernel_task_plans (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL DEFAULT 't-default',
  instance_id   TEXT NOT NULL,
  scenario_key  TEXT NOT NULL,
  goal          TEXT NOT NULL,
  -- running / completed / failed / stopped / waiting_approval
  status        TEXT NOT NULL DEFAULT 'running',
  stop_reason   TEXT,
  budget        JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- 最近一次生成的计划；plans 保留全部生成历史（含失败后被替换的计划）
  plan          JSONB,
  plans         JSONB NOT NULL DEFAULT '[]'::jsonb,
  attempts      INTEGER NOT NULL DEFAULT 0,
  replans       INTEGER NOT NULL DEFAULT 0,
  turns         INTEGER NOT NULL DEFAULT 0,
  tool_calls    INTEGER NOT NULL DEFAULT 0,
  cost_units    NUMERIC NOT NULL DEFAULT 0,
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  outputs       JSONB NOT NULL DEFAULT '{}'::jsonb,
  output        JSONB,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_kernel_task_plans_instance
  ON public.kernel_task_plans (instance_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_task_plans_tenant
  ON public.kernel_task_plans (tenant_id, created_at DESC);

-- 续跑 / 补偿 / LLM 生成器重建所需字段（ALTER 保证已建表的环境同样可重复升级）
ALTER TABLE public.kernel_task_plans
  ADD COLUMN IF NOT EXISTS input JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS completed_steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS usage JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS approval_id TEXT,
  ADD COLUMN IF NOT EXISTS pending_step_id TEXT,
  ADD COLUMN IF NOT EXISTS pending_step_index INTEGER,
  ADD COLUMN IF NOT EXISTS driver TEXT NOT NULL DEFAULT 'custom',
  ADD COLUMN IF NOT EXISTS planner_options JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_kernel_task_plans_approval
  ON public.kernel_task_plans (tenant_id, approval_id)
  WHERE approval_id IS NOT NULL;

-- ---------- 计划步骤执行事实：每次尝试的每一步一行 ----------
CREATE TABLE IF NOT EXISTS public.kernel_task_plan_steps (
  id            TEXT PRIMARY KEY,
  plan_id       TEXT NOT NULL,
  instance_id   TEXT NOT NULL,
  -- 第几次计划生成（1 = 首次）
  attempt       INTEGER NOT NULL,
  step_id       TEXT NOT NULL,
  title         TEXT,
  -- completed / failed / skipped
  status        TEXT NOT NULL,
  stop_reason   TEXT,
  -- 对应 shape_b_sessions.id（该步由一次 B 有界循环执行）
  session_id    TEXT,
  turns         INTEGER NOT NULL DEFAULT 0,
  tool_calls    INTEGER NOT NULL DEFAULT 0,
  cost_units    NUMERIC NOT NULL DEFAULT 0,
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  output        JSONB,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kernel_task_plan_steps_plan
  ON public.kernel_task_plan_steps (plan_id, attempt, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_kernel_task_plan_steps_instance
  ON public.kernel_task_plan_steps (instance_id, created_at DESC);

ALTER TABLE public.kernel_task_plan_steps
  ADD COLUMN IF NOT EXISTS approval_id TEXT,
  ADD COLUMN IF NOT EXISTS compensation_id TEXT,
  ADD COLUMN IF NOT EXISTS compensation_status TEXT,
  ADD COLUMN IF NOT EXISTS compensation_error TEXT;
