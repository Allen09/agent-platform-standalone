-- =============================================================================
-- 003_app_runtime_schema.sql
-- 将原先散落在各模块 ensureSchema() 中的运行时 DDL 统一迁移到部署期。
-- 全部幂等（CREATE ... IF NOT EXISTS / DROP ... IF EXISTS），可重复执行。
--
-- 运行：pnpm run db:init   （或直接用 psql 按序执行 migrations/*.sql）
-- =============================================================================

-- ---------- 鉴权：teams / users ----------
CREATE TABLE IF NOT EXISTS public.teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS coordinator_workflow_id TEXT;
ALTER TABLE public.teams ADD COLUMN IF NOT EXISTS config JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS public.users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  role TEXT NOT NULL DEFAULT 'viewer',
  password_hash TEXT,
  password_salt TEXT,
  team_id TEXT REFERENCES public.teams(id) ON DELETE SET NULL,
  must_change_password BOOLEAN NOT NULL DEFAULT false,
  failed_count INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 兼容已存在的 users 表：补齐缺失列
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS display_name TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'viewer';
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS password_salt TEXT;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS team_id TEXT REFERENCES public.teams(id) ON DELETE SET NULL;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS failed_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_users_email   ON public.users(email);
CREATE INDEX IF NOT EXISTS idx_users_status  ON public.users(status);
CREATE INDEX IF NOT EXISTS idx_users_role    ON public.users(role);
CREATE INDEX IF NOT EXISTS idx_users_team_id ON public.users(team_id);

-- ---------- Agent 发布：agents / agent_api_keys ----------
CREATE TABLE IF NOT EXISTS public.agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  workflow_id TEXT NOT NULL REFERENCES public.workflows(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'draft',
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  published_version INTEGER,
  created_by TEXT,
  updated_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_agents_status     ON public.agents(status);
CREATE INDEX IF NOT EXISTS idx_agents_workflow   ON public.agents(workflow_id);
CREATE INDEX IF NOT EXISTS idx_agents_created_by ON public.agents(created_by);

CREATE TABLE IF NOT EXISTS public.agent_api_keys (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES public.agents(id) ON DELETE CASCADE,
  name TEXT,
  key_prefix TEXT,
  key_hash TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  expires_at TIMESTAMPTZ,
  call_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_agent_api_keys_agent ON public.agent_api_keys(agent_id);
CREATE INDEX IF NOT EXISTS idx_agent_api_keys_hash  ON public.agent_api_keys(key_hash);

-- ---------- 多智能体团队：team_members ----------
CREATE TABLE IF NOT EXISTS public.team_members (
  team_id TEXT NOT NULL REFERENCES public.teams(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES public.agents(id) ON DELETE RESTRICT,
  role TEXT NOT NULL DEFAULT 'member',
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  added_by TEXT,
  PRIMARY KEY (team_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_agent ON public.team_members(agent_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_team_members_one_coordinator
  ON public.team_members(team_id)
  WHERE role = 'coordinator';

-- ---------- 审计日志 ----------
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id BIGSERIAL PRIMARY KEY,
  ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_id TEXT,
  actor_email TEXT,
  actor_role TEXT,
  action TEXT NOT NULL,
  resource_type TEXT,
  resource_id TEXT,
  result TEXT NOT NULL DEFAULT 'success',
  request_ip TEXT,
  user_agent TEXT,
  request_path TEXT,
  request_method TEXT,
  detail JSONB,
  error_msg TEXT
);
CREATE INDEX IF NOT EXISTS audit_logs_ts_idx        ON public.audit_logs (ts DESC);
CREATE INDEX IF NOT EXISTS audit_logs_actor_idx     ON public.audit_logs (actor_id);
CREATE INDEX IF NOT EXISTS audit_logs_action_idx    ON public.audit_logs (action);
CREATE INDEX IF NOT EXISTS audit_logs_resource_idx  ON public.audit_logs (resource_type, resource_id);
CREATE INDEX IF NOT EXISTS audit_logs_result_idx    ON public.audit_logs (result);

-- ---------- 技能/工具市场 ----------
CREATE TABLE IF NOT EXISTS public.marketplace_items (
  id text PRIMARY KEY,
  kind text NOT NULL,
  source_id text NOT NULL,
  name text NOT NULL,
  description text,
  category text,
  tags jsonb,
  icon text,
  publisher_id text,
  publisher_name text,
  version text,
  payload_snapshot jsonb,
  install_count integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'listed',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  delisted_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_mi_kind     ON public.marketplace_items(kind);
CREATE INDEX IF NOT EXISTS idx_mi_status   ON public.marketplace_items(status);
CREATE INDEX IF NOT EXISTS idx_mi_category ON public.marketplace_items(category);
CREATE INDEX IF NOT EXISTS idx_mi_source   ON public.marketplace_items(kind, source_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mi_listed_unique
  ON public.marketplace_items(kind, source_id) WHERE status = 'listed';

CREATE TABLE IF NOT EXISTS public.marketplace_installs (
  id text PRIMARY KEY,
  item_id text NOT NULL REFERENCES public.marketplace_items(id) ON DELETE CASCADE,
  installer_id text NOT NULL,
  installer_name text,
  installed_kind text,
  installed_resource_id text,
  status text NOT NULL DEFAULT 'installed',
  created_at timestamptz NOT NULL DEFAULT now(),
  uninstalled_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_installs_item      ON public.marketplace_installs(item_id);
CREATE INDEX IF NOT EXISTS idx_installs_installer ON public.marketplace_installs(installer_id);
-- 兼容旧批次：若旧索引不含 installed_kind，先删除再重建
DROP INDEX IF EXISTS public.idx_installs_unique_active;
CREATE UNIQUE INDEX IF NOT EXISTS idx_installs_unique_active
  ON public.marketplace_installs(item_id, installer_id)
  WHERE status = 'installed' AND installed_kind IN ('skill', 'mcp_tool');

-- ---------- 应用设置（LiteLLM 网关地址等） ----------
CREATE TABLE IF NOT EXISTS public.app_settings (
  key text PRIMARY KEY,
  value text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- 工作流运行时表（engine.ts 运行时 DDL 迁移） ----------
ALTER TABLE public.model_aliases ADD COLUMN IF NOT EXISTS enabled boolean DEFAULT true;

ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS parallel_count      INTEGER DEFAULT 0;
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS total_branch_count  INTEGER DEFAULT 0;
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS subgraph_count      INTEGER DEFAULT 0;
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS active_branches     JSONB DEFAULT '[]'::jsonb;
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS team_id             TEXT;
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS root_run_id         TEXT;
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS run_kind            TEXT NOT NULL DEFAULT 'workflow';
ALTER TABLE public.workflow_runs ADD COLUMN IF NOT EXISTS waiting_node_id     TEXT;

ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS iteration           INTEGER;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS scope_path          TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS container_id        TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS branch_id           TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS subgraph_depth      INTEGER DEFAULT 0;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS subgraph_instance_id TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS sub_workflow_id     TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS parent_node_run_id  TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS agent_id            TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS agent_name          TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS caller_node_run_id  TEXT;
ALTER TABLE public.workflow_node_runs ADD COLUMN IF NOT EXISTS agent_instance_id   TEXT;

CREATE INDEX IF NOT EXISTS idx_node_runs_agent ON public.workflow_node_runs(agent_id);
CREATE INDEX IF NOT EXISTS idx_runs_team       ON public.workflow_runs(team_id);
CREATE INDEX IF NOT EXISTS idx_runs_root       ON public.workflow_runs(root_run_id);

CREATE TABLE IF NOT EXISTS public.blackboard_ops (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  team_id TEXT,
  op TEXT NOT NULL,
  key TEXT NOT NULL,
  value JSONB,
  by_node TEXT,
  by_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blackboard_ops_run ON public.blackboard_ops(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_blackboard_ops_key ON public.blackboard_ops(run_id, key, created_at);

CREATE TABLE IF NOT EXISTS public.workflow_branch_runs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  parallel_id TEXT NOT NULL,
  branch_id TEXT NOT NULL,
  scope_path TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  branch_index INTEGER,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  duration_ms INTEGER,
  output JSONB,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_branch_runs_run ON public.workflow_branch_runs(run_id, parallel_id);

CREATE TABLE IF NOT EXISTS public.workflow_checkpoints (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  iteration INTEGER,
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_workflow_checkpoints_run_created ON public.workflow_checkpoints(run_id, created_at);

-- ---------- 工作流版本 ----------
ALTER TABLE public.workflows ADD COLUMN IF NOT EXISTS current_version INTEGER;

CREATE TABLE IF NOT EXISTS public.workflow_versions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES public.workflows(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  label TEXT,
  change_summary TEXT,
  graph_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_draft BOOLEAN NOT NULL DEFAULT false,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_versions_wf_ver
  ON public.workflow_versions(workflow_id, version) WHERE NOT is_draft;
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_versions_wf_draft
  ON public.workflow_versions(workflow_id) WHERE is_draft = true;
CREATE INDEX IF NOT EXISTS idx_workflow_versions_wf_created
  ON public.workflow_versions(workflow_id, created_at DESC);

-- ---------- 外键：workflow_runs → workflows（级联删除） ----------
ALTER TABLE public.workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_workflow_id_fkey;
ALTER TABLE public.workflow_runs
  ADD CONSTRAINT workflow_runs_workflow_id_fkey
  FOREIGN KEY (workflow_id)
  REFERENCES public.workflows(id) ON DELETE CASCADE;

-- =============================================================================
-- 种子数据（幂等：ON CONFLICT DO NOTHING）
-- =============================================================================

-- 默认团队
INSERT INTO public.teams (id, name, description)
VALUES ('t-default', '默认团队', '系统默认团队')
ON CONFLICT (id) DO NOTHING;

-- 默认管理员（密码 Admin@2026，scrypt N=16384 r=8 p=1 dkLen=32，固定 salt）
INSERT INTO public.users (
  id, email, display_name, role, status,
  password_hash, password_salt, team_id, must_change_password
) VALUES (
  'u-admin', 'admin@platform.local', '管理员', 'admin', 'active',
  'ffec73552bdacd2fe6904ad681d69042b69d7c441ba0f55bb81ba9ea84b8b9d8',
  'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
  't-default', true
)
ON CONFLICT (id) DO NOTHING;
