-- =============================================================================
-- 050_kernel_org_hierarchy.sql
-- 组织树：把单层 teams 升级为父子层级（parent_id + 物化路径 path）。
--
-- 约定：
--   * 全部 ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS / CREATE OR REPLACE VIEW，可重复执行；
--   * 不建函数 / 触发器 / dollar-quoting（db-init 只做简单分号切分）；
--   * 现有 teams 全部保留：parent_id 保持 NULL，path 回填为根路径 /<id>/；
--   * org_units 视图与 teams 同源，避免双写；读写路径见 src/lib/org-units.ts。
-- =============================================================================

ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS parent_id TEXT;
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS path TEXT;

CREATE INDEX IF NOT EXISTS idx_teams_parent_id ON public.teams (parent_id);

-- 物化路径前缀查询（子树过滤）：'/<root>/' 前缀匹配
CREATE INDEX IF NOT EXISTS idx_teams_path_prefix
  ON public.teams (path text_pattern_ops)
  WHERE path IS NOT NULL;

-- 已有单层组织平滑升级：全部作为根节点，路径 /<id>/，不丢任何组织。
UPDATE public.teams
   SET path = '/' || id || '/'
 WHERE path IS NULL OR path = '';

-- 组织树只读视图：与 teams 同源（id 一致），供身份/权限/管理界面统一读取。
CREATE OR REPLACE VIEW public.org_units AS
SELECT t.id,
       t.name,
       t.description,
       t.parent_id,
       t.path,
       COALESCE(NULLIF(t.config->>'manager_user_id', ''), t.owner_id) AS manager_user_id,
       t.owner_id,
       t.created_at,
       t.updated_at
  FROM public.teams t;
