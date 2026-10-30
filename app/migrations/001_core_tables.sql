-- =============================================================================
-- 001_core_tables.sql
-- 智能体归一管理平台 - 空库初始化（幂等，可重复执行）
--
-- 背景：平台部分表（users / teams / audit_logs / agents / marketplace /
--       workflows 系列等）在应用启动时由各自模块的 ensureSchema() 幂等创建；
--       但下列「基础业务表」此前由外部预置、应用代码不负责建表。
--       本文件补齐这些基础表，使一台全新的普通 PostgreSQL 即可初始化运行。
--
-- 全部使用 CREATE TABLE IF NOT EXISTS，不会破坏/覆盖已存在的表与数据。
-- 运行：pnpm run db:init   （或直接用 psql 执行本文件）
-- =============================================================================

-- ---------- 模型管理 ----------
CREATE TABLE IF NOT EXISTS models (
  id text PRIMARY KEY,
  name text NOT NULL,
  provider text NOT NULL,
  model_name text NOT NULL,
  api_base text,
  api_key text,
  api_key_masked boolean DEFAULT true,
  connect_timeout integer DEFAULT 30000,
  read_timeout integer DEFAULT 60000,
  max_retries integer DEFAULT 2,
  retry_interval integer DEFAULT 1000,
  backoff_algorithm text DEFAULT 'exponential',
  input_price_per_million numeric DEFAULT 0,
  output_price_per_million numeric DEFAULT 0,
  enabled boolean DEFAULT true,
  today_calls integer DEFAULT 0,
  today_cost numeric DEFAULT 0,
  litellm_model_id text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

-- 兼容已有库：补齐网关模型 ID 列（/model/new 返回，用于更新与删除）
ALTER TABLE models ADD COLUMN IF NOT EXISTS litellm_model_id text;

CREATE TABLE IF NOT EXISTS model_aliases (
  id text PRIMARY KEY DEFAULT ('alias-' || substr(md5(random()::text), 1, 8)),
  alias text NOT NULL,
  description text DEFAULT '',
  models jsonb DEFAULT '[]'::jsonb,
  enabled boolean DEFAULT true,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS model_aliases_alias_key ON model_aliases (alias);

CREATE TABLE IF NOT EXISTS virtual_keys (
  id text PRIMARY KEY,
  key text NOT NULL,
  name text,
  team_id text,
  user_id text,
  monthly_budget numeric DEFAULT 0,
  used_budget numeric DEFAULT 0,
  call_count integer DEFAULT 0,
  enabled boolean DEFAULT true,
  status text DEFAULT 'active',
  created_at timestamptz DEFAULT now(),
  expires_at timestamptz,
  updated_at timestamptz DEFAULT now()
);

-- ---------- MCP 工具 / 连接 ----------
CREATE TABLE IF NOT EXISTS mcp_tools (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text,
  param_count integer DEFAULT 0,
  source_service text,
  visibility text DEFAULT 'model_visible',
  status text DEFAULT 'enabled',
  input_schema jsonb DEFAULT '[]'::jsonb,
  connection_id text,
  today_calls integer DEFAULT 0,
  success_rate numeric DEFAULT 0,
  avg_latency_ms integer DEFAULT 0,
  resource_uri text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mcp_connections (
  id text PRIMARY KEY,
  name text NOT NULL,
  transport text NOT NULL,
  url text,
  command text,
  auth_type text DEFAULT 'none',
  status text DEFAULT 'disconnected',
  last_connected_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

-- ---------- 技能 ----------
CREATE TABLE IF NOT EXISTS skills (
  id text PRIMARY KEY,
  name text NOT NULL,
  description text,
  version text,
  category text,
  tags jsonb DEFAULT '[]'::jsonb,
  author text,
  status text DEFAULT 'draft',
  content text,
  "references" jsonb DEFAULT '[]'::jsonb,
  scripts jsonb DEFAULT '[]'::jsonb,
  assets jsonb DEFAULT '[]'::jsonb,
  last_modified timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

-- ---------- 对话会话 ----------
CREATE TABLE IF NOT EXISTS chat_sessions (
  id text PRIMARY KEY,
  title text NOT NULL DEFAULT '新会话',
  model text,
  system_prompt text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id text PRIMARY KEY,
  session_id text NOT NULL,
  role text NOT NULL,
  content text NOT NULL DEFAULT '',
  model text,
  prompt_tokens integer,
  completion_tokens integer,
  total_tokens integer,
  latency_ms integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages (session_id, created_at);

-- ---------- 健康检查占位表 ----------
CREATE SEQUENCE IF NOT EXISTS health_check_id_seq;
CREATE TABLE IF NOT EXISTS health_check (
  id integer PRIMARY KEY DEFAULT nextval('health_check_id_seq'),
  updated_at timestamptz DEFAULT now()
);

-- ---------- 工作流基础表（应用 ensureSchema 会在此之上幂等加列） ----------
CREATE TABLE IF NOT EXISTS workflows (
  id text PRIMARY KEY,
  name text NOT NULL,
  status text DEFAULT 'draft',
  description text,
  graph_json jsonb DEFAULT '{}'::jsonb,
  current_version text,
  owner_id text,
  team_id text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id text PRIMARY KEY,
  workflow_id text,
  status text NOT NULL DEFAULT 'running',
  trigger_input jsonb,
  final_output jsonb,
  error_message text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  duration_ms integer,
  waiting_node_id text,
  parallel_count integer DEFAULT 0,
  total_branch_count integer DEFAULT 0,
  subgraph_count integer DEFAULT 0,
  active_branches jsonb DEFAULT '[]'::jsonb,
  team_id text,
  root_run_id text,
  run_kind text NOT NULL DEFAULT 'workflow'
);
CREATE INDEX IF NOT EXISTS idx_wf_runs_wf   ON workflow_runs (workflow_id, started_at);
CREATE INDEX IF NOT EXISTS idx_runs_root    ON workflow_runs (root_run_id);
CREATE INDEX IF NOT EXISTS idx_runs_team    ON workflow_runs (team_id);

CREATE TABLE IF NOT EXISTS workflow_node_runs (
  id text PRIMARY KEY,
  run_id text NOT NULL,
  node_id text NOT NULL,
  node_type text,
  status text NOT NULL,
  input jsonb,
  output jsonb,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  duration_ms integer,
  iteration integer,
  scope_path text,
  container_id text,
  branch_id text,
  subgraph_depth integer DEFAULT 0,
  subgraph_instance_id text,
  sub_workflow_id text,
  parent_node_run_id text,
  agent_id text,
  agent_name text,
  caller_node_run_id text,
  agent_instance_id text
);
CREATE INDEX IF NOT EXISTS idx_wf_node_runs_run ON workflow_node_runs (run_id);
CREATE INDEX IF NOT EXISTS idx_node_runs_agent   ON workflow_node_runs (agent_id);
