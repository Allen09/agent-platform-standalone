-- =============================================================================
-- 017_kernel_k3_shape_d_f.sql
-- 形态 D（事件驱动）与形态 F（批量作业）的执行事实表。
--
-- 约定与 015 一致：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 只记录治理事实（事件、水位、批次、条目结果），不存业务字段。
-- =============================================================================

-- ---------- 形态 D：持久化事件（先落库再消费，重启不丢） ----------
CREATE TABLE IF NOT EXISTS public.kernel_events (
  id TEXT PRIMARY KEY,
  scenario_key TEXT NOT NULL,
  -- 订阅键：场景声明的业务事件类型（如 invoice.received）
  event_key TEXT NOT NULL,
  -- 幂等键：同 scenario+event_key 下重复投递只产生一次动作
  idempotency_key TEXT NOT NULL,
  event_time TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- pending / claimed / consumed / skipped / awaiting_approval / dead
  status TEXT NOT NULL DEFAULT 'pending',
  -- 投递来源实例（事件属于谁投的）
  instance_id TEXT,
  -- 实际消费该事件的实例（可能是后续重启后的新实例）
  consumed_by_instance_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  result JSONB,
  claimed_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- 事件幂等键唯一性在 020 迁移里按租户域重建（不同租户可复用同一业务幂等键）
CREATE INDEX IF NOT EXISTS idx_kernel_events_idempotency_legacy
  ON public.kernel_events (scenario_key, event_key, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_kernel_events_pending
  ON public.kernel_events (scenario_key, event_key, status, event_time);
CREATE INDEX IF NOT EXISTS idx_kernel_events_instance
  ON public.kernel_events (instance_id, created_at DESC);

-- ---------- 形态 D：订阅水位与去重计数（按 scenario+event_key 一行） ----------
CREATE TABLE IF NOT EXISTS public.shape_d_subscriptions (
  id TEXT PRIMARY KEY,
  scenario_key TEXT NOT NULL,
  event_key TEXT NOT NULL,
  -- 事件时间水位：早于水位的事件按乱序丢弃（记 skipped，不产生动作）
  watermark_at TIMESTAMPTZ,
  last_event_id TEXT,
  consumed_count BIGINT NOT NULL DEFAULT 0,
  duplicate_count BIGINT NOT NULL DEFAULT 0,
  skipped_count BIGINT NOT NULL DEFAULT 0,
  failed_count BIGINT NOT NULL DEFAULT 0,
  dead_count BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- 订阅键唯一性在 020 迁移里按租户域重建（每个租户各自维护订阅水位）
CREATE INDEX IF NOT EXISTS idx_shape_d_subscriptions_key_legacy
  ON public.shape_d_subscriptions (scenario_key, event_key);

-- ---------- 形态 F：一个批次一行（允许部分成功） ----------
CREATE TABLE IF NOT EXISTS public.shape_f_batches (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  -- running / succeeded / partial / failed
  status TEXT NOT NULL DEFAULT 'running',
  -- completed / item_limit / timeout / budget_limit / approval_pending / denied / failed
  stop_reason TEXT,
  budget JSONB NOT NULL DEFAULT '{}'::jsonb,
  total_items INTEGER NOT NULL DEFAULT 0,
  succeeded_items INTEGER NOT NULL DEFAULT 0,
  failed_items INTEGER NOT NULL DEFAULT 0,
  skipped_items INTEGER NOT NULL DEFAULT 0,
  cost_units NUMERIC NOT NULL DEFAULT 0,
  retry_of_batch_id TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_shape_f_batches_instance
  ON public.shape_f_batches (instance_id, started_at DESC);

-- ---------- 形态 F：条目级结果（失败条目可单独重试） ----------
CREATE TABLE IF NOT EXISTS public.shape_f_items (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  item_key TEXT NOT NULL,
  -- pending / succeeded / failed / skipped / dead
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  output JSONB,
  error TEXT,
  duration_ms INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shape_f_items_batch_key
  ON public.shape_f_items (batch_id, item_key);
CREATE INDEX IF NOT EXISTS idx_shape_f_items_batch
  ON public.shape_f_items (batch_id, seq);
CREATE INDEX IF NOT EXISTS idx_shape_f_items_instance
  ON public.shape_f_items (instance_id, created_at DESC);
