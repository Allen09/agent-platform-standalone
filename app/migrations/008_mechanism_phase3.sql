-- 008: 三期增量 —— hybrid 组合编排、Agent 工具化、精度漂移监控、运行服务启停
-- 仅新增列/表，不改动 001~007；本文件由 `pnpm run db:init` 顺序执行，必须幂等。

-- ============ 1. 模型类型（mechanism / hybrid） ============

ALTER TABLE public.mechanism_models ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'mechanism';

CREATE INDEX IF NOT EXISTS idx_mechanism_models_kind
  ON public.mechanism_models(kind, status);

-- ============ 2. 版本级 hybrid 编排描述 ============

ALTER TABLE public.mechanism_model_versions ADD COLUMN IF NOT EXISTS hybrid_plan jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ============ 3. 运行服务启停 ============

ALTER TABLE public.mechanism_runtimes ADD COLUMN IF NOT EXISTS enabled boolean NOT NULL DEFAULT true;

-- 复用既有 MCP 工具注册表：补充出参 schema（Agent 工具化）
ALTER TABLE public.mcp_tools ADD COLUMN IF NOT EXISTS output_schema jsonb NOT NULL DEFAULT '[]'::jsonb;

-- ============ 4. hybrid 步骤执行轨迹（每一步的模型/版本/耗时/token） ============

CREATE TABLE IF NOT EXISTS public.mechanism_hybrid_step_runs (
  id                text PRIMARY KEY,
  invocation_id     text NOT NULL,
  model_id          text NOT NULL,
  version_id        text,
  version           integer,
  step_index        integer NOT NULL DEFAULT 0,
  step_id           text NOT NULL,
  step_kind         text NOT NULL,
  model_ref         text,
  status            text NOT NULL DEFAULT 'success',
  degraded          boolean NOT NULL DEFAULT false,
  fallback          text,
  latency_ms        integer,
  prompt_tokens     integer,
  completion_tokens integer,
  total_tokens      integer,
  input             jsonb NOT NULL DEFAULT '{}'::jsonb,
  output            jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message     text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mechanism_hybrid_steps_inv
  ON public.mechanism_hybrid_step_runs(invocation_id, step_index);
CREATE INDEX IF NOT EXISTS idx_mechanism_hybrid_steps_model
  ON public.mechanism_hybrid_step_runs(model_id, created_at DESC);

-- ============ 5. 精度漂移：实际值样本 ============

CREATE TABLE IF NOT EXISTS public.mechanism_precision_samples (
  id               text PRIMARY KEY,
  model_id         text NOT NULL,
  version_id       text,
  version          integer,
  line_id          text,
  output_code      text NOT NULL,
  actual_value     numeric NOT NULL,
  predicted_value  numeric NOT NULL,
  invocation_id    text,
  source           text NOT NULL DEFAULT 'manual',
  observed_at      timestamptz NOT NULL DEFAULT now(),
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_mechanism_samples_model_time
  ON public.mechanism_precision_samples(model_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_samples_model_output
  ON public.mechanism_precision_samples(model_id, output_code, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_samples_model_version
  ON public.mechanism_precision_samples(model_id, version, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_samples_model_line
  ON public.mechanism_precision_samples(model_id, line_id, observed_at DESC);

-- ============ 6. 精度漂移：阈值配置（按模型/输出） ============

CREATE TABLE IF NOT EXISTS public.mechanism_drift_configs (
  id                     text PRIMARY KEY,
  model_id               text NOT NULL,
  output_code            text NOT NULL DEFAULT '*',
  window_days            integer NOT NULL DEFAULT 7,
  error_threshold        numeric,
  mae_threshold          numeric,
  bias_threshold         numeric,
  exceed_ratio_threshold numeric NOT NULL DEFAULT 0.3,
  min_samples            integer NOT NULL DEFAULT 1,
  enabled                boolean NOT NULL DEFAULT true,
  schedule_cron          text,
  created_by             text,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mechanism_drift_configs_model_output
  ON public.mechanism_drift_configs(model_id, output_code);

-- ============ 7. 精度漂移：告警记录 ============

CREATE TABLE IF NOT EXISTS public.mechanism_drift_alerts (
  id                 text PRIMARY KEY,
  model_id           text NOT NULL,
  version            integer,
  line_id            text,
  output_code        text NOT NULL,
  window_start       timestamptz,
  window_end         timestamptz,
  sample_size        integer NOT NULL DEFAULT 0,
  mae                numeric,
  bias_mean          numeric,
  exceed_ratio       numeric,
  error_threshold    numeric,
  mae_threshold      numeric,
  bias_threshold     numeric,
  exceed_threshold   numeric,
  triggered_reason   text,
  status             text NOT NULL DEFAULT 'open',
  detail             jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  ack_by             text,
  ack_at             timestamptz
);

CREATE INDEX IF NOT EXISTS idx_mechanism_drift_alerts_model_time
  ON public.mechanism_drift_alerts(model_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mechanism_drift_alerts_status
  ON public.mechanism_drift_alerts(status, created_at DESC);

-- ============ 8. 调用量按天预聚合（灰度/漂移大数据量查询入口） ============

CREATE TABLE IF NOT EXISTS public.mechanism_invocation_daily (
  day          date NOT NULL,
  model_id     text NOT NULL,
  version_id   text NOT NULL DEFAULT '',
  line_id      text NOT NULL DEFAULT '',
  calls        bigint NOT NULL DEFAULT 0,
  errors       bigint NOT NULL DEFAULT 0,
  timeouts     bigint NOT NULL DEFAULT 0,
  latency_sum  bigint NOT NULL DEFAULT 0,
  latency_max  integer NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (day, model_id, version_id, line_id)
);

CREATE INDEX IF NOT EXISTS idx_mechanism_inv_daily_model
  ON public.mechanism_invocation_daily(model_id, day DESC);
