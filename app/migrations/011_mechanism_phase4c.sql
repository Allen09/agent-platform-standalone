-- 011_mechanism_phase4c.sql
-- 第四期遗留收尾：
--   1) 延迟直方图把 1~2s 从单个 1s 宽桶细化为 250ms 粒度（1000/1250/1500/1750/2000），
--      解决 P50 落点误差 ~20% 的问题；历史 latency_buckets 按新边界全量重算，保证新旧口径一致。
--   2) 迁移当天（011 执行当天）已存在的汇总行标记为过渡口径 partial：
--      迁移之前的调用没有逐条超阈计数，这些行仍计入分母，接口通过 over_threshold_partial_rows /
--      over_threshold_transition_date 暴露"当天比例可能偏低"。
--   3) scheduler_leases：跨实例 tick 锁的心跳/租约表，供其它实例检测僵死持有者并强制断开持锁连接。
-- 说明：001~010 已应用，本文件只做增量 DDL + 数据回填；不使用 plpgsql（db:init 切分器不支持 dollar-quoting）。

-- ============ 1. 延迟直方图：1~2s 细化 + 历史重算 ============

-- 新边界（毫秒，桶 i 覆盖 [edges[i], edges[i+1])，桶 24 为 >=120000 开区间）：
--   0:<1 1:<2 2:<5 3:<10 4:<20 5:<50 6:<100 7:<200 8:<500 9:<1000
--   10:<1250 11:<1500 12:<1750 13:<2000 14:<5000 15:<10000
--   16:<12000 17:<15000 18:<20000 19:<30000 20:<45000 21:<60000
--   22:<90000 23:<120000 24:>=120000
-- 与 app/src/lib/mechanism-metrics.ts 的 LATENCY_BUCKET_EDGES 严格一致。
COMMENT ON COLUMN public.mechanism_invocation_daily.latency_buckets IS
  '延迟直方图 {桶序号: 次数}。011 边界：0:<1ms … 9:<1000ms 10:<1250 11:<1500 12:<1750 13:<2000 '
  '14:<5000 15:<10000 16:<12000 17:<15000 18:<20000 19:<30000 20:<45000 21:<60000 22:<90000 '
  '23:<120000 24:>=120000ms。桶序号必须与 mechanism-metrics.ts 的 LATENCY_BUCKET_EDGES 一致。';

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
        WHEN latency_ms < 1250 THEN 10
        WHEN latency_ms < 1500 THEN 11
        WHEN latency_ms < 1750 THEN 12
        WHEN latency_ms < 2000 THEN 13
        WHEN latency_ms < 5000 THEN 14
        WHEN latency_ms < 10000 THEN 15
        WHEN latency_ms < 12000 THEN 16
        WHEN latency_ms < 15000 THEN 17
        WHEN latency_ms < 20000 THEN 18
        WHEN latency_ms < 30000 THEN 19
        WHEN latency_ms < 45000 THEN 20
        WHEN latency_ms < 60000 THEN 21
        WHEN latency_ms < 90000 THEN 22
        WHEN latency_ms < 120000 THEN 23
        ELSE 24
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

-- ============ 2. 迁移当天过渡口径标记（幂等） ============

COMMENT ON COLUMN public.mechanism_invocation_daily.over_threshold_mode IS
  'exact=逐条口径；legacy=011 之前的历史行（不参与比例）；'
  'partial=011 迁移当天的行（迁移前调用未逐条计数，计入分母但分子可能偏低）。';

-- 首次执行 011 时记录过渡口径起始日；重复执行（含次日再跑 db:init）不会改写该值
INSERT INTO public.app_settings (key, value, updated_at)
VALUES ('mechanism.over_threshold_transition_date', CURRENT_DATE::text, now())
ON CONFLICT (key) DO NOTHING;

-- 仅当"记录的过渡日 == 今天"时才标记，保证后续重复执行不会把新一天的数据误标为 partial
UPDATE public.mechanism_invocation_daily
SET over_threshold_mode = 'partial'
WHERE day = CURRENT_DATE
  AND over_threshold_mode <> 'partial'
  AND EXISTS (
    SELECT 1 FROM public.app_settings
     WHERE key = 'mechanism.over_threshold_transition_date'
       AND value = CURRENT_DATE::text
  );

-- ============ 3. 跨实例 tick 锁的心跳/租约表 ============

CREATE TABLE IF NOT EXISTS public.scheduler_leases (
  lock_key        bigint PRIMARY KEY,
  holder_pid      integer NOT NULL,
  holder_instance text NOT NULL DEFAULT '',
  acquired_at     timestamptz NOT NULL DEFAULT now(),
  heartbeat_at    timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.scheduler_leases IS
  'scheduler tick 跨实例互斥锁的持有者心跳。持有者进程僵死时 heartbeat_at 不再推进，'
  '其它实例可据此判定并 pg_terminate_backend(holder_pid) 强制释放会话级 advisory lock。';

CREATE INDEX IF NOT EXISTS idx_scheduler_leases_heartbeat
  ON public.scheduler_leases(heartbeat_at);
