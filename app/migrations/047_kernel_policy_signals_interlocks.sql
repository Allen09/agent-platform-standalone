-- =============================================================================
-- 047_kernel_policy_signals_interlocks.sql
-- P3.2：工艺机理输出与安全联锁接入策略仲裁层。
--
-- 约定：
--   * 全部 CREATE TABLE / INDEX IF NOT EXISTS，可被 `pnpm run db:init` 重复执行；
--   * 不建函数 / 触发器 / dollar-quoting；
--   * 信号只来自平台内数据（信号值表 + 已发布机理模型），不接真实 PLC / MES。
-- =============================================================================

-- ---------- 1. 策略 → 机理模型绑定（机理输出注入策略输入） ----------
CREATE TABLE IF NOT EXISTS public.policy_signal_bindings (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL DEFAULT 't-default',
  policy_key     TEXT NOT NULL,
  policy_version INTEGER NOT NULL DEFAULT 0,   -- 0 = 该 key 所有版本生效
  scenario_key   TEXT,
  model_id       TEXT NOT NULL,
  version_policy TEXT NOT NULL DEFAULT 'latest_published',
  pinned_version INTEGER,
  input_mapping  JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_prefix  TEXT,                          -- 缺省取模型 code
  enabled        BOOLEAN NOT NULL DEFAULT TRUE,
  created_by     TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_signal_bindings_scope
  ON public.policy_signal_bindings (
    tenant_id,
    policy_key,
    policy_version,
    (COALESCE(scenario_key, '*')),
    model_id
  );
CREATE INDEX IF NOT EXISTS idx_policy_signal_bindings_policy
  ON public.policy_signal_bindings (tenant_id, policy_key, enabled);

-- ---------- 2. 平台内安全信号值（人工 / HTTP 写入） ----------
CREATE TABLE IF NOT EXISTS public.safety_signal_values (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL DEFAULT 't-default',
  signal_key   TEXT NOT NULL,
  line_id      TEXT,
  value_number NUMERIC,
  value_boolean BOOLEAN,
  value_text   TEXT,
  quality      TEXT NOT NULL DEFAULT 'good',   -- good | uncertain | bad
  source       TEXT NOT NULL DEFAULT 'manual', -- manual | http | mechanism
  observed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_signal_values_scope
  ON public.safety_signal_values (tenant_id, signal_key, (COALESCE(line_id, '*')));
CREATE INDEX IF NOT EXISTS idx_safety_signal_values_observed
  ON public.safety_signal_values (tenant_id, observed_at DESC);

-- ---------- 3. 安全联锁定义 ----------
CREATE TABLE IF NOT EXISTS public.safety_interlocks (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL DEFAULT 't-default',
  interlock_key     TEXT NOT NULL,
  name              TEXT NOT NULL,
  description       TEXT,
  scenario_key      TEXT,
  policy_key        TEXT,
  policy_version    INTEGER NOT NULL DEFAULT 0, -- 0 = 绑定该 key 所有版本
  line_id           TEXT,
  severity          TEXT NOT NULL DEFAULT 'critical', -- warning | critical
  action            TEXT NOT NULL DEFAULT 'reject',   -- reject | shutdown
  requires_approval BOOLEAN NOT NULL DEFAULT TRUE,
  approver_role     TEXT NOT NULL DEFAULT 'admin',
  condition         JSONB NOT NULL,                    -- rule / all / any / not（禁止 aggregate）
  signal_keys       JSONB NOT NULL DEFAULT '[]'::jsonb,
  enabled           BOOLEAN NOT NULL DEFAULT TRUE,
  version           INTEGER NOT NULL DEFAULT 1,
  created_by        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_safety_interlocks_key
  ON public.safety_interlocks (tenant_id, interlock_key);
CREATE INDEX IF NOT EXISTS idx_safety_interlocks_scope
  ON public.safety_interlocks (tenant_id, enabled, scenario_key, policy_key);

-- ---------- 4. 联锁求值记录（误报 / 漏报统计源） ----------
CREATE TABLE IF NOT EXISTS public.safety_interlock_evaluations (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL DEFAULT 't-default',
  interlock_id   TEXT NOT NULL,
  interlock_key  TEXT NOT NULL,
  scenario_key   TEXT,
  instance_id    TEXT,
  policy_key     TEXT,
  policy_version INTEGER,
  action         TEXT NOT NULL,
  severity       TEXT NOT NULL,
  triggered      BOOLEAN NOT NULL DEFAULT FALSE,
  decision       TEXT,                          -- allow | require_approval | reject
  matched_paths  JSONB NOT NULL DEFAULT '[]'::jsonb,
  signals        JSONB NOT NULL DEFAULT '{}'::jsonb,
  input_digest   TEXT,
  label          TEXT NOT NULL DEFAULT 'unlabeled',
                                                -- unlabeled | true_positive | false_positive | false_negative | true_negative
  label_note     TEXT,
  labeled_by     TEXT,
  labeled_at     TIMESTAMPTZ,
  latency_ms     INTEGER,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_safety_interlock_eval_key_time
  ON public.safety_interlock_evaluations (tenant_id, interlock_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_safety_interlock_eval_label
  ON public.safety_interlock_evaluations (tenant_id, label, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_safety_interlock_eval_instance
  ON public.safety_interlock_evaluations (instance_id);

-- ---------- 5. 联锁动作（必须走审批） ----------
CREATE TABLE IF NOT EXISTS public.safety_interlock_actions (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL DEFAULT 't-default',
  evaluation_id     TEXT NOT NULL,
  interlock_id      TEXT NOT NULL,
  interlock_key     TEXT NOT NULL,
  scenario_key      TEXT,
  instance_id       TEXT,
  action            TEXT NOT NULL,                -- reject | shutdown
  status            TEXT NOT NULL DEFAULT 'pending_approval',
                                                 -- pending_approval | executed | rejected | failed
  requested_by      TEXT,
  requested_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approver_role     TEXT NOT NULL DEFAULT 'admin',
  decided_by        TEXT,
  decided_at        TIMESTAMPTZ,
  decision_comment  TEXT,
  executed_at       TIMESTAMPTZ,
  execution_note    TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_safety_interlock_actions_status
  ON public.safety_interlock_actions (tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_safety_interlock_actions_interlock
  ON public.safety_interlock_actions (tenant_id, interlock_key, created_at DESC);
