-- =============================================================================
-- 030_kernel_t4_canvas.sql
-- 双轨落地：画布只当编辑器，执行一律走内核。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 旧运行历史不迁移：workflow_runs / workflow_node_runs 等旧表保留原样，
--     清理由独立脚本 scripts/cleanup-workflow-runs.mjs 显式执行（默认 dry-run）。
-- =============================================================================

-- ---------- 1. 画布导出物（保存时生成，供内核执行入口读取） ----------
-- manifest_json     ：导出的场景 manifest（已通过准入校验的才落库）
-- manifest_checksum ：导出物摘要（幂等判断 / 证据）
-- manifest_error    ：准入校验未通过时的具体原因（不静默失败）
ALTER TABLE public.workflows ADD COLUMN IF NOT EXISTS manifest_json JSONB;
ALTER TABLE public.workflows ADD COLUMN IF NOT EXISTS manifest_checksum TEXT;
ALTER TABLE public.workflows ADD COLUMN IF NOT EXISTS manifest_error TEXT;
ALTER TABLE public.workflows ADD COLUMN IF NOT EXISTS manifest_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_workflows_manifest_checksum
  ON public.workflows (manifest_checksum);

-- ---------- 2. 画布场景的登记表（canvas.workflow 场景声明使用） ----------
-- 一条记录 = 一次「画布 → 内核实例」的执行映射；节点级明细不再落旧运行表。
CREATE TABLE IF NOT EXISTS public.scn_canvas_workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  actor_id TEXT,
  manifest_checksum TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  error_message TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_canvas_runs_instance
  ON public.scn_canvas_workflow_runs (instance_id);
CREATE INDEX IF NOT EXISTS idx_canvas_runs_workflow
  ON public.scn_canvas_workflow_runs (tenant_id, workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_canvas_runs_run
  ON public.scn_canvas_workflow_runs (run_id);
