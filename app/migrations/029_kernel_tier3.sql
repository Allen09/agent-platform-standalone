-- =============================================================================
-- 029_kernel_tier3.sql
-- 第三梯队：合规级审计导出 / 通知外发通道 / 健康探针与并发闸门。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 所有对外数据表都带 tenant_id，查询必须带租户条件（admin 也不能跨租户）；
--   * 并发闸门与业务计量配额（kernel_quota_*）分表，互不混用。
-- =============================================================================

-- ---------- 0. 迁移台账（readiness 探针读取当前 schema 版本） ----------
CREATE TABLE IF NOT EXISTS public.kernel_schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------- 1. 法律保留（legal hold） ----------
-- scope_type = 'tenant'：整个租户的保留策略冻结；
-- scope_type = 'resource'：仅冻结指定资源（resource_type + resource_id）。
CREATE TABLE IF NOT EXISTS public.kernel_legal_holds (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  reason TEXT NOT NULL,
  placed_by TEXT NOT NULL,
  placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_by TEXT,
  released_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_kernel_legal_holds_scope
  ON public.kernel_legal_holds (tenant_id, scope_type, released_at);
CREATE INDEX IF NOT EXISTS idx_kernel_legal_holds_resource
  ON public.kernel_legal_holds (tenant_id, resource_type, resource_id, released_at);

-- ---------- 2. 审计导出记录（每次导出留痕，可复核） ----------
CREATE TABLE IF NOT EXISTS public.kernel_audit_exports (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  format TEXT NOT NULL,
  from_seq BIGINT NOT NULL,
  to_seq BIGINT NOT NULL,
  row_count INTEGER NOT NULL,
  first_prev_hash TEXT,
  last_head_hash TEXT,
  content_sha256 TEXT NOT NULL,
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  requested_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.kernel_audit_exports
  ADD COLUMN IF NOT EXISTS generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_kernel_audit_exports_tenant
  ON public.kernel_audit_exports (tenant_id, created_at DESC);

-- ---------- 3. 通知渠道与投递状态 ----------
-- 渠道凭据只存「引用」（例如 env:KERNEL_NOTIFY_TOKEN），不落明文。
CREATE TABLE IF NOT EXISTS public.kernel_notification_channels (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  credential_ref TEXT,
  events JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  backoff_ms INTEGER NOT NULL DEFAULT 5000,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, channel, endpoint)
);
CREATE INDEX IF NOT EXISTS idx_kernel_notification_channels_tenant
  ON public.kernel_notification_channels (tenant_id, enabled);

-- status: pending / sending / succeeded / failed / retrying / dead
CREATE TABLE IF NOT EXISTS public.kernel_notification_deliveries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  response_status INTEGER,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_notification_deliveries_due
  ON public.kernel_notification_deliveries (tenant_id, status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_kernel_notification_deliveries_recent
  ON public.kernel_notification_deliveries (tenant_id, created_at DESC);

-- ---------- 4. 并发闸门（与业务计量配额分表） ----------
-- scenario_key = '*' 表示租户级默认；具体场景行优先。
CREATE TABLE IF NOT EXISTS public.kernel_concurrency_limits (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL DEFAULT '*',
  max_instances INTEGER,
  max_tool_qps INTEGER,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, scenario_key)
);

CREATE TABLE IF NOT EXISTS public.kernel_concurrency_leases (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_concurrency_leases_instance
  ON public.kernel_concurrency_leases (instance_id);
CREATE INDEX IF NOT EXISTS idx_kernel_concurrency_leases_active
  ON public.kernel_concurrency_leases (tenant_id, scenario_key, released_at);

-- 工具调用 QPS：1 秒固定窗口，超限快速拒绝（不排队）。
CREATE TABLE IF NOT EXISTS public.kernel_tool_qps_windows (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, scenario_key, window_start)
);
