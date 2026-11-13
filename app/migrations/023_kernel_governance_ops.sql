-- =============================================================================
-- 023_kernel_governance_ops.sql
-- 治理收尾四项：灰度放量 / 数据保留与脱敏 / 审计分页 / 订阅变更审批。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 的分号切分不支持 $$ 块）；
--   * 平台级治理事实（灰度状态、灰度阈值）只有一份；
--     租户隔离落在「谁能操作 / 能查到哪些租户的数据」上，admin 也不能跨租户。
-- =============================================================================

-- ---------- 1. 灰度状态（扩展版本表，不新建版本事实表） ----------
-- gray_status: idle / running / paused / rolled_back
ALTER TABLE public.kernel_scenario_versions ADD COLUMN IF NOT EXISTS gray_status TEXT NOT NULL DEFAULT 'idle';
ALTER TABLE public.kernel_scenario_versions ADD COLUMN IF NOT EXISTS gray_started_at TIMESTAMPTZ;
ALTER TABLE public.kernel_scenario_versions ADD COLUMN IF NOT EXISTS gray_paused_at TIMESTAMPTZ;
ALTER TABLE public.kernel_scenario_versions ADD COLUMN IF NOT EXISTS gray_pause_reason TEXT;

-- 灰度阈值：按场景一行，平台级（放量决策是平台动作）
CREATE TABLE IF NOT EXISTS public.kernel_scenario_gray_policies (
  scenario_key TEXT PRIMARY KEY,
  -- 观测样本不足时不触发自动暂停，避免刚放量就误停
  min_samples INTEGER NOT NULL DEFAULT 20,
  max_error_rate NUMERIC(6, 4) NOT NULL DEFAULT 0.2000,
  max_p95_latency_ms INTEGER NOT NULL DEFAULT 5000,
  auto_pause BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 灰度操作历史（放量 / 暂停 / 恢复 / 回滚 / 自动暂停），审计之外的快速查询视图
CREATE TABLE IF NOT EXISTS public.kernel_scenario_gray_events (
  id TEXT PRIMARY KEY,
  -- 操作者租户；平台自动暂停记为 platform
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  version TEXT NOT NULL,
  action TEXT NOT NULL,
  percent INTEGER,
  actor_id TEXT,
  reason TEXT,
  metrics JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_gray_events_scenario
  ON public.kernel_scenario_gray_events (scenario_key, created_at DESC);

-- 按版本聚合指标的索引（灰度观测只扫这个区间）
CREATE INDEX IF NOT EXISTS idx_kernel_instances_version
  ON public.kernel_instances (tenant_id, scenario_key, scenario_version, created_at DESC);

-- ---------- 2. 数据保留策略（默认 + 租户覆盖） ----------
CREATE TABLE IF NOT EXISTS public.kernel_retention_defaults (
  resource_type TEXT PRIMARY KEY,
  retain_days INTEGER NOT NULL,
  -- archive / delete
  action TEXT NOT NULL DEFAULT 'archive',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO public.kernel_retention_defaults (resource_type, retain_days, action) VALUES
  ('instances',  365, 'archive'),
  ('events',      90, 'delete'),
  ('jobs',        90, 'delete'),
  ('run_events',  90, 'archive'),
  ('audit',      365, 'archive'),
  ('llm_usage',  365, 'archive')
ON CONFLICT (resource_type) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.kernel_retention_policies (
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  retain_days INTEGER NOT NULL,
  action TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, resource_type)
);

-- 非审计资源的归档区：原行搬到这里再删源表，payload 保留可查
CREATE TABLE IF NOT EXISTS public.kernel_retention_archive (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  source_id TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  archived_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_retention_archive_scope
  ON public.kernel_retention_archive (tenant_id, resource_type, archived_at DESC);

-- ---------- 3. 审计归档（账本 append-only，归档只做区间清单 + 明细副本） ----------
-- 审计链是全局单链，物理删除任何一行都会让链断裂；因此 audit 的 retain 动作
-- 固定为「归档不删除」：写入区间清单与边界哈希，主账本原样保留，校验接口照常通过。
CREATE TABLE IF NOT EXISTS public.kernel_audit_archives (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  from_seq BIGINT NOT NULL,
  to_seq BIGINT NOT NULL,
  row_count INTEGER NOT NULL,
  first_prev_hash TEXT,
  first_hash TEXT,
  last_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kernel_audit_archives_tenant
  ON public.kernel_audit_archives (tenant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.kernel_audit_archive_events (
  archive_id TEXT NOT NULL,
  seq BIGINT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (archive_id, seq)
);

-- ---------- 4. 脱敏规则（租户级覆盖；未配置时使用代码内置默认规则） ----------
CREATE TABLE IF NOT EXISTS public.kernel_masking_rules (
  tenant_id TEXT NOT NULL,
  field_key TEXT NOT NULL,
  -- phone / id_card / email / account / name
  mask_type TEXT NOT NULL DEFAULT 'account',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (tenant_id, field_key)
);

-- ---------- 5. 订阅变更审批（变更先挂起，批准后才落到订阅事实表） ----------
CREATE TABLE IF NOT EXISTS public.kernel_subscription_change_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scenario_key TEXT NOT NULL,
  event_key TEXT NOT NULL,
  -- upsert / delete
  operation TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  -- pending / approved / rejected / cancelled
  status TEXT NOT NULL DEFAULT 'pending',
  approval_version INTEGER NOT NULL DEFAULT 1,
  requested_by TEXT NOT NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  assignee_user_id TEXT,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  decision_comment TEXT,
  applied_at TIMESTAMPTZ,
  emergency BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_kernel_subscription_changes_pending
  ON public.kernel_subscription_change_requests (tenant_id, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_subscription_changes_scope
  ON public.kernel_subscription_change_requests (tenant_id, scenario_key, event_key);

-- 紧急通道开关：默认关闭，必须显式配置后才允许绕过审批
CREATE TABLE IF NOT EXISTS public.kernel_subscription_approval_settings (
  tenant_id TEXT PRIMARY KEY,
  emergency_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  approver_user_id TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
