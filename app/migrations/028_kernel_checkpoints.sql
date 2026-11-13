-- =============================================================================
-- 028_kernel_checkpoints.sql
-- P1-6 断点续跑：流程步骤级 checkpoint（当前步骤、游标、已产生副作用清单）。
--
-- 设计要点：
--   - 唯一键 = 租户 + 实例 + run（同一实例同一流程只有一份断点）；
--   - step_index 是「下一个待执行步骤」的下标，step_id 是崩溃时正在执行的步骤；
--   - cursor 保存流程到当前为止的输入（恢复时不重放已完成步骤）；
--   - side_effects 是已产生副作用的业务键清单，恢复时先查真实状态再决定继续或补偿；
--   - 全部按 tenant_id 硬隔离，内核代码不出现任何行业词。
--
-- 幂等、可被 db:init 重复执行；不使用 $$ 块。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_checkpoints (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  flow_key TEXT NOT NULL,
  step_index INTEGER NOT NULL DEFAULT 0,
  step_id TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  cursor JSONB NOT NULL DEFAULT '{}'::jsonb,
  outputs JSONB NOT NULL DEFAULT '[]'::jsonb,
  side_effects JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, instance_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_kernel_checkpoints_instance
  ON public.kernel_checkpoints (tenant_id, instance_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_kernel_checkpoints_status
  ON public.kernel_checkpoints (tenant_id, status, updated_at DESC);
