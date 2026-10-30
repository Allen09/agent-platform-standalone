-- LLM 调用记账表：自建成本/用量统计，替代 LiteLLM 的 SpendLogs / Daily*Spend
-- 幂等，可重复执行

CREATE TABLE IF NOT EXISTS llm_usage_logs (
  id text PRIMARY KEY,
  model_name text NOT NULL,
  model_alias text,
  provider text,
  source text NOT NULL DEFAULT 'other',
  stream boolean NOT NULL DEFAULT false,
  prompt_tokens integer NOT NULL DEFAULT 0,
  completion_tokens integer NOT NULL DEFAULT 0,
  reasoning_tokens integer NOT NULL DEFAULT 0,
  total_tokens integer NOT NULL DEFAULT 0,
  cost numeric(12, 6) NOT NULL DEFAULT 0,
  latency_ms integer,
  status text NOT NULL DEFAULT 'success',
  error_type text,
  user_id text,
  team_id text,
  agent_id text,
  run_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_created ON llm_usage_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_model ON llm_usage_logs (model_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_alias ON llm_usage_logs (model_alias, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_source ON llm_usage_logs (source, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_team ON llm_usage_logs (team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_llm_usage_user ON llm_usage_logs (user_id, created_at DESC);
