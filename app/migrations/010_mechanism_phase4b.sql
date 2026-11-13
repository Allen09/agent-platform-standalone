-- 010_mechanism_phase4b.sql
-- 第四期收尾：
--   1) mechanism_invocation_daily 增加逐条超阈次数累计列 over_threshold_counts（口径精确化）
--   2) over_threshold_mode 标记口径变更边界（legacy/exact），避免新旧数据混算
--   3) 延迟直方图桶边界细化（重点收窄 >10s 区间），并按新边界重算历史 latency_buckets
-- 说明：001~009 已应用，本文件只做增量 DDL + 历史数据回填；不使用 plpgsql（db:init 切分器不支持 dollar-quoting）。

-- ============ 1. 逐条超阈计数列 + 口径标记 ============

ALTER TABLE public.mechanism_invocation_daily
  ADD COLUMN IF NOT EXISTS over_threshold_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS over_threshold_mode   text  NOT NULL DEFAULT 'exact';

COMMENT ON COLUMN public.mechanism_invocation_daily.over_threshold_counts IS
  '逐条调用累计的超阈次数：{output_code: count}。同一 (invocation, output) 最多计 1 次；'
  '阈值取 drift 配置绝对误差阈值（输出级覆盖默认 *），参照值为已发布基准版本最近 window_days 的逐输出均值。';

COMMENT ON COLUMN public.mechanism_invocation_daily.over_threshold_mode IS
  'exact=逐条口径（010 起）；legacy=010 之前的历史行，无逐条计数，指标接口不计入。';

-- 历史行（含本日已存在但产生于 010 之前的部分）标记为 legacy，精确统计从 010 首次写入起算。
-- 分母 output_counts 与超阈计数均按 exact 行累计，两侧同时排除 legacy，不会新旧混算。
UPDATE public.mechanism_invocation_daily
SET over_threshold_mode = 'legacy'
WHERE day < CURRENT_DATE
  AND over_threshold_mode <> 'legacy';

-- 回填起始时间（口径变更日）：写入 app_settings 供接口/前端展示
INSERT INTO public.app_settings (key, value, updated_at)
VALUES ('mechanism.over_threshold_since', CURRENT_DATE::text, now())
ON CONFLICT (key) DO UPDATE
SET value = EXCLUDED.value, updated_at = now();

-- ============ 2. 延迟直方图：按新桶边界重算历史数据 ============

-- 新边界（毫秒，桶 i 覆盖 [edges[i], edges[i+1])，桶 21 为 >=120000 开区间）：
--   0:<1 1:<2 2:<5 3:<10 4:<20 5:<50 6:<100 7:<200 8:<500 9:<1000 10:<2000
--   11:<5000 12:<10000 13:<12000 14:<15000 15:<20000 16:<30000 17:<45000
--   18:<60000 19:<90000 20:<120000 21:>=120000
-- 与 app/src/lib/mechanism-metrics.ts 的 LATENCY_BUCKET_EDGES 严格一致。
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
        WHEN latency_ms < 12000 THEN 13
        WHEN latency_ms < 15000 THEN 14
        WHEN latency_ms < 20000 THEN 15
        WHEN latency_ms < 30000 THEN 16
        WHEN latency_ms < 45000 THEN 17
        WHEN latency_ms < 60000 THEN 18
        WHEN latency_ms < 90000 THEN 19
        WHEN latency_ms < 120000 THEN 20
        ELSE 21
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
  AND d.day = s.day;

-- 同时修正 latency_max，保证 P99 开区间兜底与历史数据一致
UPDATE public.mechanism_invocation_daily d
SET latency_max = s.max_latency
FROM (
  SELECT
    model_id,
    version_id,
    COALESCE(line_id, '') AS line_id,
    created_at::date AS day,
    MAX(latency_ms) AS max_latency
  FROM public.mechanism_model_invocations
  WHERE created_at IS NOT NULL AND latency_ms IS NOT NULL
  GROUP BY 1, 2, 3, 4
) s
WHERE d.model_id = s.model_id
  AND d.version_id = s.version_id
  AND d.line_id = s.line_id
  AND d.day = s.day
  AND s.max_latency IS NOT NULL;
