-- =============================================================================
-- 021_kernel_plugin_metering.sql
-- 场景包插件化/版本化 + 租户级场景开关 + 统一计量账本 + 审批通知。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 场景版本与租户开关属于平台治理事实，租户条件落在「租户设置」与「用量」上。
-- =============================================================================

-- ---------- 1. 场景包版本（目录扫描发现的每个版本一行） ----------
CREATE TABLE IF NOT EXISTS public.kernel_scenario_versions (
  id TEXT PRIMARY KEY,
  scenario_key TEXT NOT NULL,
  version TEXT NOT NULL,
  -- manifest 的 sha256（加载前校验，防止同版本被悄悄改写）
  checksum TEXT NOT NULL,
  manifest JSONB NOT NULL,
  -- approved / pending / revoked
  status TEXT NOT NULL DEFAULT 'pending',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  -- 灰度比例（0-100）：按租户哈希分流到该版本
  gray_percent INTEGER NOT NULL DEFAULT 0,
  -- 当前稳定版本（每个场景最多一行）
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by TEXT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_kernel_scenario_versions_key
  ON public.kernel_scenario_versions (scenario_key, version);
CREATE UNIQUE INDEX IF NOT EXISTS uq_kernel_scenario_versions_current
  ON public.kernel_scenario_versions (scenario_key) WHERE is_current;

-- ---------- 2. 租户级场景开关（平台目录共享，开关按租户独立） ----------
CREATE TABLE IF NOT EXISTS public.kernel_scenario_tenant_settings (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, scenario_key)
);
CREATE INDEX IF NOT EXISTS idx_kernel_scenario_tenant_settings_scenario
  ON public.kernel_scenario_tenant_settings (scenario_key, enabled);

-- ---------- 3. 租户版本钉选（回滚 / 定向验证） ----------
CREATE TABLE IF NOT EXISTS public.kernel_scenario_rollouts (
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  version TEXT NOT NULL,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, scenario_key)
);

-- ---------- 4. 统一计量账本（tool_calls / event_consumptions / cost_units） ----------
CREATE TABLE IF NOT EXISTS public.kernel_usage_ledger (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  instance_id TEXT NOT NULL DEFAULT '',
  metric TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  reserved NUMERIC NOT NULL DEFAULT 0,
  consumed NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_kernel_usage_ledger_scope
  ON public.kernel_usage_ledger (tenant_id, scenario_key, instance_id, metric, window_start);
CREATE INDEX IF NOT EXISTS idx_kernel_usage_ledger_tenant_metric
  ON public.kernel_usage_ledger (tenant_id, scenario_key, metric, window_start);

CREATE TABLE IF NOT EXISTS public.kernel_usage_reservations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  instance_id TEXT NOT NULL DEFAULT '',
  metric TEXT NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  amount NUMERIC NOT NULL,
  -- reserved / committed / released
  status TEXT NOT NULL DEFAULT 'reserved',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_usage_reservations_scope
  ON public.kernel_usage_reservations (tenant_id, metric, status);

-- ---------- 5. 站内通知（审批待办 / 升级改派） ----------
CREATE TABLE IF NOT EXISTS public.kernel_notifications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  resource_type TEXT,
  resource_id TEXT,
  instance_id TEXT,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_notifications_user
  ON public.kernel_notifications (tenant_id, user_id, read_at, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_notifications_resource
  ON public.kernel_notifications (tenant_id, resource_type, resource_id);

-- ---------- 6. 聚合查询辅助索引 ----------
CREATE INDEX IF NOT EXISTS idx_kernel_approvals_tenant_decided
  ON public.kernel_approvals (tenant_id, decided_at);
CREATE INDEX IF NOT EXISTS idx_kernel_events_tenant_status
  ON public.kernel_events (tenant_id, scenario_key, status, created_at);

-- ---------- 7. LLM 成本按实例归集 ----------
ALTER TABLE public.llm_usage_logs ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.llm_usage_logs ADD COLUMN IF NOT EXISTS instance_id TEXT;
CREATE INDEX IF NOT EXISTS idx_llm_usage_tenant ON public.llm_usage_logs (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_instance ON public.llm_usage_logs (instance_id, created_at DESC);

-- ---------- 8. 计量指标注册（数据驱动，新增指标不改代码） ----------
INSERT INTO public.kernel_metric_registry (metric, unit, description) VALUES
  ('tool_calls', 'count', '统一工具出口调用次数（内核计量）'),
  ('event_consumptions', 'count', '形态 D 事件消费数（内核计量）'),
  ('cost_units', 'unit', '成本单位（工具/沙箱/批量统一计量）'),
  ('dead_letter_backlog', 'count', '死信积压量（可告警指标）')
ON CONFLICT (metric) DO NOTHING;
