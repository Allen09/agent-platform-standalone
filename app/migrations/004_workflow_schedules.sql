-- =============================================================================
-- 004_workflow_schedules.sql
-- 工作流定时 / 周期调度表。
--
-- 设计要点：
--   - cron_expr 为标准 5 段 cron（分 时 日 月 周），时区由 timezone 决定
--   - next_run_at 预计算：调度 tick 只扫 next_run_at <= now() 的行，成本恒定
--   - 补跑策略固定为「只补最近一次」：到期即触发一次，随后跳到下一个未来时点
--   - overlap_policy = 'skip'：上一次运行仍在 running 时，本轮跳过不触发
--
-- 全部幂等，可重复执行。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.workflow_schedules (
  id             TEXT PRIMARY KEY,
  workflow_id    TEXT NOT NULL REFERENCES public.workflows(id) ON DELETE CASCADE,
  name           TEXT,
  cron_expr      TEXT NOT NULL,
  timezone       TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  input_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  overlap_policy TEXT NOT NULL DEFAULT 'skip',
  last_run_at    TIMESTAMPTZ,
  last_run_id    TEXT,
  last_status    TEXT,
  last_error     TEXT,
  next_run_at    TIMESTAMPTZ,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wf_schedules_due
  ON public.workflow_schedules (next_run_at)
  WHERE enabled;

CREATE INDEX IF NOT EXISTS idx_wf_schedules_workflow
  ON public.workflow_schedules (workflow_id);

-- 运行记录标记触发来源（manual / api / schedule:<schedule_id>），便于列表筛选
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS trigger_source TEXT;
