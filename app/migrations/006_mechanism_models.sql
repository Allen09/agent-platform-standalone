-- 006: 钢铁领域机理模型管理（统一模型资产 + 机理模型表族）
-- 说明：本文件由 `pnpm run db:init` 在部署期顺序执行，必须幂等（IF NOT EXISTS / ON CONFLICT DO NOTHING）。
-- 运行期只做只读存在性校验，不执行 DDL（见 app/src/lib/db.ts assertTablesExist）。

-- ============ 1. 钢铁工序 / 产线字典 ============

CREATE TABLE IF NOT EXISTS public.steel_processes (
  id            text PRIMARY KEY,
  code          text NOT NULL UNIQUE,
  name          text NOT NULL,
  parent_code   text,
  sort_order    integer NOT NULL DEFAULT 0,
  enabled       boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_steel_processes_parent ON public.steel_processes(parent_code, sort_order);

CREATE TABLE IF NOT EXISTS public.steel_lines (
  id            text PRIMARY KEY,
  code          text NOT NULL UNIQUE,
  name          text NOT NULL,
  process_code  text NOT NULL,
  workshop      text,
  site          text,
  enabled       boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_steel_lines_process ON public.steel_lines(process_code, enabled);

-- ============ 2. 统一模型资产登记（llm / mechanism / hybrid） ============

CREATE TABLE IF NOT EXISTS public.model_registry (
  id            text PRIMARY KEY,
  kind          text NOT NULL,
  code          text NOT NULL UNIQUE,
  name          text NOT NULL,
  description   text,
  domain        text NOT NULL DEFAULT 'steel',
  source_ref    text,
  owner_id      text,
  owner_name    text,
  team_id       text,
  status        text NOT NULL DEFAULT 'draft',
  tags          jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_model_registry_kind   ON public.model_registry(kind, status);
CREATE INDEX IF NOT EXISTS idx_model_registry_team   ON public.model_registry(team_id);
CREATE INDEX IF NOT EXISTS idx_model_registry_owner  ON public.model_registry(owner_id);
CREATE INDEX IF NOT EXISTS idx_model_registry_source ON public.model_registry(kind, source_ref);
CREATE INDEX IF NOT EXISTS idx_model_registry_tags   ON public.model_registry USING gin(tags);

-- 将既有大模型登记为统一资产（不修改 models 表，仅建立目录映射）
INSERT INTO public.model_registry (id, kind, code, name, description, domain, source_ref, status, created_at, updated_at)
SELECT
  'mreg_llm_' || id,
  'llm',
  'llm:' || id,
  name,
  '大模型：' || provider || ' / ' || model_name,
  'llm',
  id,
  CASE WHEN enabled THEN 'published' ELSE 'draft' END,
  created_at,
  updated_at
FROM public.models
ON CONFLICT (code) DO NOTHING;

-- ============ 3. 机理模型主体 ============

CREATE TABLE IF NOT EXISTS public.mechanism_models (
  id                     text PRIMARY KEY,
  asset_id               text NOT NULL UNIQUE,
  code                   text NOT NULL UNIQUE,
  name                   text NOT NULL,
  name_en                text,
  description            text,
  process_code           text NOT NULL,
  line_id                text,
  mechanism_type         text NOT NULL DEFAULT 'physical',
  applicable_conditions  jsonb NOT NULL DEFAULT '{}'::jsonb,
  accuracy_metrics       jsonb NOT NULL DEFAULT '{}'::jsonb,
  owner_id               text,
  owner_name             text,
  contact                text,
  tags                   jsonb NOT NULL DEFAULT '[]'::jsonb,
  status                 text NOT NULL DEFAULT 'draft',
  enabled                boolean NOT NULL DEFAULT true,
  latest_version         integer NOT NULL DEFAULT 0,
  published_version      integer,
  gray_version           integer,
  created_by             text,
  updated_by             text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  published_at           timestamptz,
  offline_at             timestamptz,
  deleted_at             timestamptz
);

CREATE INDEX IF NOT EXISTS idx_mechanism_models_process ON public.mechanism_models(process_code, status);
CREATE INDEX IF NOT EXISTS idx_mechanism_models_line    ON public.mechanism_models(line_id);
CREATE INDEX IF NOT EXISTS idx_mechanism_models_status  ON public.mechanism_models(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_models_owner   ON public.mechanism_models(owner_id);
CREATE INDEX IF NOT EXISTS idx_mechanism_models_type    ON public.mechanism_models(mechanism_type);
CREATE INDEX IF NOT EXISTS idx_mechanism_models_tags    ON public.mechanism_models USING gin(tags);

-- ============ 4. 版本 ============

CREATE TABLE IF NOT EXISTS public.mechanism_model_versions (
  id                text PRIMARY KEY,
  model_id          text NOT NULL REFERENCES public.mechanism_models(id) ON DELETE CASCADE,
  version           integer NOT NULL,
  status            text NOT NULL DEFAULT 'draft',
  execution_mode    text NOT NULL DEFAULT 'formula',
  runtime_id        text,
  runtime_config    jsonb NOT NULL DEFAULT '{}'::jsonb,
  precision_spec    jsonb NOT NULL DEFAULT '{}'::jsonb,
  gray_config       jsonb NOT NULL DEFAULT '{}'::jsonb,
  change_summary    text,
  validation_result jsonb NOT NULL DEFAULT '{}'::jsonb,
  published_at      timestamptz,
  published_by      text,
  offline_at        timestamptz,
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mechanism_versions_model_version
  ON public.mechanism_model_versions(model_id, version);
CREATE INDEX IF NOT EXISTS idx_mechanism_versions_status
  ON public.mechanism_model_versions(status, published_at DESC);

-- ============ 5. 变量（输入 / 输出 / 参数 / 常量） ============

CREATE TABLE IF NOT EXISTS public.mechanism_model_variables (
  id             text PRIMARY KEY,
  version_id     text NOT NULL REFERENCES public.mechanism_model_versions(id) ON DELETE CASCADE,
  direction      text NOT NULL,
  code           text NOT NULL,
  name           text NOT NULL,
  unit           text,
  dimension      text,
  data_type      text NOT NULL DEFAULT 'number',
  required       boolean NOT NULL DEFAULT true,
  default_value  jsonb,
  min_value      numeric,
  max_value      numeric,
  enum_values    jsonb NOT NULL DEFAULT '[]'::jsonb,
  source_type    text,
  source_tag     text,
  tunable        boolean NOT NULL DEFAULT false,
  calibrated_at  timestamptz,
  calibrated_by  text,
  description    text,
  sort_order     integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mechanism_vars_version_dir_code
  ON public.mechanism_model_variables(version_id, direction, code);
CREATE INDEX IF NOT EXISTS idx_mechanism_vars_version
  ON public.mechanism_model_variables(version_id, sort_order);

-- ============ 6. 公式 ============

CREATE TABLE IF NOT EXISTS public.mechanism_model_formulas (
  id              text PRIMARY KEY,
  version_id      text NOT NULL REFERENCES public.mechanism_model_versions(id) ON DELETE CASCADE,
  output_code     text NOT NULL,
  expression      text NOT NULL,
  expression_lang text NOT NULL DEFAULT 'safe-arith',
  unit            text,
  depends_on      jsonb NOT NULL DEFAULT '[]'::jsonb,
  description     text,
  sort_order      integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mechanism_formulas_version_output
  ON public.mechanism_model_formulas(version_id, output_code);
CREATE INDEX IF NOT EXISTS idx_mechanism_formulas_version
  ON public.mechanism_model_formulas(version_id, sort_order);

-- ============ 7. 外部运行服务（密钥只存引用 auth_ref） ============

CREATE TABLE IF NOT EXISTS public.mechanism_runtimes (
  id                text PRIMARY KEY,
  name              text NOT NULL,
  type              text NOT NULL DEFAULT 'rest',
  base_url          text,
  health_path       text,
  auth_type         text NOT NULL DEFAULT 'none',
  auth_ref          text,
  default_timeout_ms integer NOT NULL DEFAULT 30000,
  max_retries       integer NOT NULL DEFAULT 1,
  status            text NOT NULL DEFAULT 'unknown',
  last_checked_at   timestamptz,
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- ============ 8. 产线 / 版本绑定 ============

CREATE TABLE IF NOT EXISTS public.mechanism_model_bindings (
  id             text PRIMARY KEY,
  model_id       text NOT NULL REFERENCES public.mechanism_models(id) ON DELETE CASCADE,
  version_id     text REFERENCES public.mechanism_model_versions(id) ON DELETE SET NULL,
  line_id        text NOT NULL,
  role           text NOT NULL DEFAULT 'primary',
  enabled        boolean NOT NULL DEFAULT true,
  effective_from timestamptz,
  effective_to   timestamptz,
  created_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mechanism_bindings_model_line_role
  ON public.mechanism_model_bindings(model_id, line_id, role);
CREATE INDEX IF NOT EXISTS idx_mechanism_bindings_line
  ON public.mechanism_model_bindings(line_id, enabled);
CREATE INDEX IF NOT EXISTS idx_mechanism_bindings_version
  ON public.mechanism_model_bindings(version_id);

-- ============ 9. 调用记录 ============

CREATE TABLE IF NOT EXISTS public.mechanism_model_invocations (
  id              text PRIMARY KEY,
  model_id        text NOT NULL,
  version_id      text,
  model_code      text NOT NULL,
  version         integer,
  source          text NOT NULL DEFAULT 'manual',
  workflow_id     text,
  run_id          text,
  node_id         text,
  agent_id        text,
  user_id         text,
  team_id         text,
  inputs          jsonb NOT NULL DEFAULT '{}'::jsonb,
  params_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  outputs         jsonb NOT NULL DEFAULT '{}'::jsonb,
  unit_warnings   jsonb NOT NULL DEFAULT '[]'::jsonb,
  status          text NOT NULL DEFAULT 'success',
  error_type      text,
  error_message   text,
  latency_ms      integer,
  trace_id        text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mechanism_inv_model_time ON public.mechanism_model_invocations(model_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_inv_version    ON public.mechanism_model_invocations(version_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_inv_run        ON public.mechanism_model_invocations(run_id);
CREATE INDEX IF NOT EXISTS idx_mechanism_inv_user       ON public.mechanism_model_invocations(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_inv_status     ON public.mechanism_model_invocations(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_inv_source     ON public.mechanism_model_invocations(source, created_at DESC);

-- ============ 10. 钢铁工序种子数据 ============

INSERT INTO public.steel_processes (id, code, name, sort_order) VALUES
  ('proc_iron_bf',    'IRON_BF',       '高炉炼铁', 10),
  ('proc_iron_dri',   'IRON_DRI',      '直接还原', 20),
  ('proc_steel_bof',  'STEEL_BOF',     '转炉炼钢', 30),
  ('proc_steel_eaf',  'STEEL_EAF',     '电炉炼钢', 40),
  ('proc_steel_lf',   'STEEL_LF',      '精炼', 50),
  ('proc_cast_cc',    'CAST_CC',       '连铸', 60),
  ('proc_roll_hot',   'ROLL_HOT',      '热轧', 70),
  ('proc_roll_cold',  'ROLL_COLD',     '冷轧', 80),
  ('proc_heat_furnace','HEAT_FURNACE', '加热炉', 90),
  ('proc_energy_media','ENERGY_MEDIA', '能源介质', 100),
  ('proc_quality',    'QUALITY',       '质量判定', 110)
ON CONFLICT (code) DO NOTHING;

INSERT INTO public.steel_lines (id, code, name, process_code, workshop) VALUES
  ('line_bf_1',  'BF-1',  '1#高炉', 'IRON_BF', '炼铁厂'),
  ('line_bf_2',  'BF-2',  '2#高炉', 'IRON_BF', '炼铁厂'),
  ('line_bof_1', 'BOF-1', '1#转炉', 'STEEL_BOF', '炼钢厂'),
  ('line_bof_2', 'BOF-2', '2#转炉', 'STEEL_BOF', '炼钢厂'),
  ('line_cc_1',  'CC-1',  '1#连铸机', 'CAST_CC', '炼钢厂'),
  ('line_hsm_1', 'HSM-1', '1#热轧线', 'ROLL_HOT', '热轧厂')
ON CONFLICT (code) DO NOTHING;
