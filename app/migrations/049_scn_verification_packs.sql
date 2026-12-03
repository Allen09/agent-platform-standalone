-- =============================================================================
-- 049_scn_verification_packs.sql
-- 三个验证场景包的自有表（只允许 scn_<key>_* 前缀）：
--   * analytics.insight  -> scn_analytics_insight_*
--   * device.ops         -> scn_device_ops_*
--   * batch.sim          -> scn_batch_sim_*
--
-- 约定：全部 IF NOT EXISTS，可被 `pnpm run db:init` 重复执行；
-- 不建函数 / 触发器 / dollar-quoting。
-- =============================================================================

-- ---------- analytics.insight：经营事实 + 扫描预算探针 + 查询留痕 ----------
CREATE TABLE IF NOT EXISTS public.scn_analytics_insight_orders (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  region        TEXT NOT NULL,
  amount_cents  BIGINT NOT NULL,
  order_status  TEXT NOT NULL DEFAULT 'paid',
  ordered_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scn_analytics_insight_orders_tenant
  ON public.scn_analytics_insight_orders (tenant_id, region);

CREATE TABLE IF NOT EXISTS public.scn_analytics_insight_probe (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  payload    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS public.scn_analytics_insight_queries (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  instance_id     TEXT,
  question        TEXT,
  answer          TEXT,
  row_count       INTEGER NOT NULL DEFAULT 0,
  budget_blocked  BOOLEAN NOT NULL DEFAULT FALSE,
  detail          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------- device.ops：平台内写入的模拟信号 + 动作留痕 ----------
CREATE TABLE IF NOT EXISTS public.scn_device_ops_signals (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  signal_key  TEXT NOT NULL,
  action      TEXT NOT NULL,
  severity    TEXT NOT NULL DEFAULT 'low',
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  status      TEXT NOT NULL DEFAULT 'pending',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_scn_device_ops_signals_key
  ON public.scn_device_ops_signals (tenant_id, signal_key);

CREATE INDEX IF NOT EXISTS idx_scn_device_ops_signals_pending
  ON public.scn_device_ops_signals (tenant_id, status, created_at);

CREATE TABLE IF NOT EXISTS public.scn_device_ops_actions (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  instance_id  TEXT,
  signal_key   TEXT,
  device_id    TEXT NOT NULL,
  action_name  TEXT NOT NULL,
  status       TEXT NOT NULL,
  approval_id  TEXT,
  detail       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scn_device_ops_actions_instance
  ON public.scn_device_ops_actions (tenant_id, instance_id, created_at);

-- ---------- batch.sim：批次汇总 + 失败条目人工待办 ----------
CREATE TABLE IF NOT EXISTS public.scn_batch_sim_jobs (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  instance_id  TEXT,
  batch_id     TEXT NOT NULL,
  status       TEXT NOT NULL,
  stop_reason  TEXT,
  total_items  INTEGER NOT NULL DEFAULT 0,
  succeeded    INTEGER NOT NULL DEFAULT 0,
  failed       INTEGER NOT NULL DEFAULT 0,
  cost_units   INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_scn_batch_sim_jobs_batch
  ON public.scn_batch_sim_jobs (tenant_id, batch_id);

CREATE TABLE IF NOT EXISTS public.scn_batch_sim_todos (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  batch_id    TEXT NOT NULL,
  item_key    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_scn_batch_sim_todos_item
  ON public.scn_batch_sim_todos (batch_id, item_key);
