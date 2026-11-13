-- 007: 二期增量 —— 外部 runtime 调用观测、数据源 provider 注册
-- 仅新增列/表，不改动 001~006；本文件由 `pnpm run db:init` 顺序执行，必须幂等。

-- ============ 1. 外部运行服务：补充请求方法 / 路径模板 / 静态请求头 ============

ALTER TABLE public.mechanism_runtimes ADD COLUMN IF NOT EXISTS method text NOT NULL DEFAULT 'POST';
ALTER TABLE public.mechanism_runtimes ADD COLUMN IF NOT EXISTS path_template text;
ALTER TABLE public.mechanism_runtimes ADD COLUMN IF NOT EXISTS health_method text NOT NULL DEFAULT 'GET';
ALTER TABLE public.mechanism_runtimes ADD COLUMN IF NOT EXISTS headers jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.mechanism_runtimes ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE public.mechanism_runtimes ADD COLUMN IF NOT EXISTS last_error text;

-- ============ 2. 调用记录：统一 runtime 观测字段 ============

ALTER TABLE public.mechanism_model_invocations ADD COLUMN IF NOT EXISTS runtime_type text;
ALTER TABLE public.mechanism_model_invocations ADD COLUMN IF NOT EXISTS http_status integer;
ALTER TABLE public.mechanism_model_invocations ADD COLUMN IF NOT EXISTS error_code text;
ALTER TABLE public.mechanism_model_invocations ADD COLUMN IF NOT EXISTS raw_response text;
ALTER TABLE public.mechanism_model_invocations ADD COLUMN IF NOT EXISTS attempts integer;
ALTER TABLE public.mechanism_model_invocations ADD COLUMN IF NOT EXISTS line_id text;
ALTER TABLE public.mechanism_model_invocations ADD COLUMN IF NOT EXISTS data_source_id text;

CREATE INDEX IF NOT EXISTS idx_mechanism_inv_model_version_time
  ON public.mechanism_model_invocations(model_id, version_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_inv_model_line_time
  ON public.mechanism_model_invocations(model_id, line_id, created_at DESC);

-- ============ 3. 数据源 provider 注册（manual / workflow / http；MES/L1/实时库仅注册位） ============

CREATE TABLE IF NOT EXISTS public.mechanism_data_sources (
  id             text PRIMARY KEY,
  name           text NOT NULL,
  provider       text NOT NULL DEFAULT 'manual',
  description    text,
  base_url       text,
  method         text NOT NULL DEFAULT 'GET',
  path_template  text,
  auth_type      text NOT NULL DEFAULT 'none',
  auth_ref       text,
  timeout_ms     integer NOT NULL DEFAULT 5000,
  max_retries    integer NOT NULL DEFAULT 0,
  field_mapping  jsonb NOT NULL DEFAULT '{}'::jsonb,
  config         jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled        boolean NOT NULL DEFAULT true,
  status         text NOT NULL DEFAULT 'unknown',
  last_checked_at timestamptz,
  last_error     text,
  created_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mechanism_data_sources_provider
  ON public.mechanism_data_sources(provider, enabled);
