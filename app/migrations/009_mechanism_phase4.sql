-- 009_mechanism_phase4.sql
-- 第四期：
--   1) 精度漂移评估接入进程内 scheduler（新增 next_run_at / last_* / timezone）
--   2) mechanism_invocation_daily 增加延迟直方图与输出均值预聚合，供灰度/metrics 只读汇总表
-- 说明：001~008 已应用，本文件只做增量 DDL + 历史数据回填。

-- ============ 1. 漂移调度字段 ============

ALTER TABLE public.mechanism_drift_configs
  ADD COLUMN IF NOT EXISTS timezone     text NOT NULL DEFAULT 'UTC',
  ADD COLUMN IF NOT EXISTS next_run_at  timestamptz,
  ADD COLUMN IF NOT EXISTS last_run_at  timestamptz,
  ADD COLUMN IF NOT EXISTS last_status  text,
  ADD COLUMN IF NOT EXISTS last_error   text;

CREATE INDEX IF NOT EXISTS idx_mechanism_drift_configs_next_run
  ON public.mechanism_drift_configs(next_run_at)
  WHERE enabled = TRUE AND schedule_cron IS NOT NULL;

-- ============ 2. 延迟直方图 + 输出均值预聚合 ============

ALTER TABLE public.mechanism_invocation_daily
  ADD COLUMN IF NOT EXISTS latency_buckets jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS output_sums     jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS output_counts   jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 说明：jsonb 逐键求和以内联 UNION ALL + GROUP BY 实现（不使用 plpgsql 函数，
-- 因为 db:init 的语句切分器不支持 dollar-quoting）。

-- ============ 3. 历史数据回填（只回填空桶，避免重复累加） ============

-- 3.1 延迟直方图：桶边界与 app/src/lib/mechanism-metrics.ts 的 LATENCY_BUCKET_EDGES 保持一致
--     0:<1ms 1:<2 2:<5 3:<10 4:<20 5:<50 6:<100 7:<200 8:<500 9:<1000 10:<2000 11:<5000 12:<10000 13:<30000 14:>=30000
UPDATE public.mechanism_invocation_daily d
SET latency_buckets = s.buckets
FROM (
  SELECT
    model_id,
    version_id,
    line_id,
    day,
    jsonb_object_agg(bucket_idx::text, cnt) AS buckets
  FROM (
    SELECT
      model_id,
      version_id,
      COALESCE(line_id, '') AS line_id,
      created_at::date AS day,
      CASE
        WHEN latency_ms IS NULL OR latency_ms < 1 THEN 0
        WHEN latency_ms < 2 THEN 1
        WHEN latency_ms < 5 THEN 2
        WHEN latency_ms < 10 THEN 3
        WHEN latency_ms < 20 THEN 4
        WHEN latency_ms < 50 THEN 5
        WHEN latency_ms < 100 THEN 6
        WHEN latency_ms < 200 THEN 7
        WHEN latency_ms < 500 THEN 8
        WHEN latency_ms < 1000 THEN 9
        WHEN latency_ms < 2000 THEN 10
        WHEN latency_ms < 5000 THEN 11
        WHEN latency_ms < 10000 THEN 12
        WHEN latency_ms < 30000 THEN 13
        ELSE 14
      END AS bucket_idx,
      COUNT(*) AS cnt
    FROM public.mechanism_model_invocations
    WHERE created_at IS NOT NULL
    GROUP BY 1, 2, 3, 4, 5
  ) t
  GROUP BY 1, 2, 3, 4
) s
WHERE d.model_id = s.model_id
  AND d.version_id = s.version_id
  AND d.line_id = s.line_id
  AND d.day = s.day
  AND d.latency_buckets = '{}'::jsonb;

-- 3.2 输出均值：回填 output_sums / output_counts（仅数值型输出）
UPDATE public.mechanism_invocation_daily d
SET output_sums = s.sums
FROM (
  SELECT
    model_id,
    version_id,
    COALESCE(line_id, '') AS line_id,
    created_at::date AS day,
    jsonb_object_agg(k, total) AS sums
  FROM (
    SELECT
      i.model_id,
      i.version_id,
      i.line_id,
      i.created_at,
      o.k,
      SUM(o.v::numeric) AS total
    FROM public.mechanism_model_invocations i,
         LATERAL jsonb_each_text(i.outputs) AS o(k, v)
    WHERE i.outputs IS NOT NULL
      AND o.v ~ '^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$'
    GROUP BY 1, 2, 3, 4, 5
  ) x
  GROUP BY 1, 2, 3, 4
) s
WHERE d.model_id = s.model_id
  AND d.version_id = s.version_id
  AND d.line_id = s.line_id
  AND d.day = s.day
  AND d.output_counts = '{}'::jsonb;

UPDATE public.mechanism_invocation_daily d
SET output_counts = c.cnts
FROM (
  SELECT
    model_id,
    version_id,
    COALESCE(line_id, '') AS line_id,
    created_at::date AS day,
    jsonb_object_agg(k, n) AS cnts
  FROM (
    SELECT
      i.model_id,
      i.version_id,
      i.line_id,
      i.created_at,
      o.k,
      COUNT(*)::numeric AS n
    FROM public.mechanism_model_invocations i,
         LATERAL jsonb_each_text(i.outputs) AS o(k, v)
    WHERE i.outputs IS NOT NULL
      AND o.v ~ '^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$'
    GROUP BY 1, 2, 3, 4, 5
  ) x
  GROUP BY 1, 2, 3, 4
) c
WHERE d.model_id = c.model_id
  AND d.version_id = c.version_id
  AND d.line_id = c.line_id
  AND d.day = c.day
  AND d.output_counts = '{}'::jsonb;
