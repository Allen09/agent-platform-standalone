-- 012_resource_ownership.sql
-- 资源级授权所需的归属列补齐。
-- 说明：
--   * 历史行不做回填，owner_id 保持 NULL；按“仅管理员可写”处理（见 lib/access.ts），
--     避免把历史资源放开成“任意成员可改”。
--   * workflows.owner_id、mechanism_runtimes.created_by、mechanism_data_sources.created_by
--     已在前序迁移中存在，这里只补缺失的 models / teams。

ALTER TABLE public.models ADD COLUMN IF NOT EXISTS owner_id text;
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS owner_id text;

CREATE INDEX IF NOT EXISTS idx_models_owner ON public.models(owner_id);
CREATE INDEX IF NOT EXISTS idx_teams_owner ON public.teams(owner_id);

COMMENT ON COLUMN public.models.owner_id IS '创建者 users.id；为空表示历史资源，仅管理员可写';
COMMENT ON COLUMN public.teams.owner_id IS '创建者 users.id；为空表示历史资源，仅管理员可写';
