-- =============================================================================
-- 038_kernel_release_control.sql
-- 发布控制面：形态开关 shape_flags + kill switch 三作用域索引。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 按分号切分）；
--   * shape_flags 记录各形态的启停与组织白名单；缺行视为启用（向后兼容）。
--   * kernel_kill_switches 复用 scope_type/scope_key 主键承载 scenario / shape / metric
--     三作用域，本迁移只补筛选索引，不新增表。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.shape_flags (
  shape TEXT PRIMARY KEY,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  -- 关闭时仅对这些组织放行（组织单元 id 列表）
  whitelist_orgs JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT,
  updated_by TEXT,
  tenant_id TEXT NOT NULL DEFAULT 't-default',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_shape_flags_tenant ON public.shape_flags (tenant_id);

-- kill switch 三作用域共用一张表：补一个按作用域 + 启停的筛选索引
CREATE INDEX IF NOT EXISTS idx_kernel_kill_switches_scope
  ON public.kernel_kill_switches (scope_type, enabled);
