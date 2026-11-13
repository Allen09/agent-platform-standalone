-- =============================================================================
-- 020_kernel_k4_tenant.sql
-- 多租户：内核表与 scn_* 统一加 tenant_id，查询强制带租户条件。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 历史数据统一归入默认租户 t-default，不出现「不带租户条件才可见」的数据；
--   * 平台级目录表（scenario_registry / metric_registry / kill_switches /
--     quota_policies）同样带 tenant_id，但语义是「平台行归属」而非隔离维度：
--     它们描述的是平台能力与策略定义，所有租户共享；租户隔离落在用量与执行事实表。
--   * 唯一键按租户重新划域：不同租户可以出现相同业务幂等键。
-- =============================================================================

-- ---------- 1. 执行事实表：加租户列 ----------
ALTER TABLE public.kernel_instances        ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_resources        ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_approvals        ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_audit_events     ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_jobs             ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_quota_usage      ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_cache            ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_run_events       ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_events           ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_a_runs            ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_b_sessions        ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_b_turns           ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_c_compensations   ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_c_steps           ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_d_subscriptions   ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_f_batches         ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.shape_f_items           ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';

-- ---------- 2. 平台级目录表：记录归属租户（不参与隔离） ----------
ALTER TABLE public.kernel_scenario_registry ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_metric_registry   ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_kill_switches     ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.kernel_quota_policies    ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';

-- ---------- 3. 场景私有表：加租户列 ----------
ALTER TABLE public.scn_expense_reimburse_claims ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
ALTER TABLE public.scn_expense_reimburse_ledger ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';

-- ---------- 4. 用户：租户与组织正交（同组织可属不同租户） ----------
ALTER TABLE public.users ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 't-default';
CREATE INDEX IF NOT EXISTS idx_users_tenant ON public.users (tenant_id);

-- ---------- 5. 唯一键按租户重新划域 ----------
DROP INDEX IF EXISTS public.uq_kernel_events_idempotency;
DROP INDEX IF EXISTS public.idx_kernel_events_idempotency_legacy;
CREATE UNIQUE INDEX IF NOT EXISTS uq_kernel_events_idempotency_tenant
  ON public.kernel_events (tenant_id, scenario_key, event_key, idempotency_key);

DROP INDEX IF EXISTS public.uq_shape_d_subscriptions_key;
DROP INDEX IF EXISTS public.idx_shape_d_subscriptions_key_legacy;
CREATE UNIQUE INDEX IF NOT EXISTS uq_shape_d_subscriptions_tenant
  ON public.shape_d_subscriptions (tenant_id, scenario_key, event_key);

DROP INDEX IF EXISTS public.idx_kernel_quota_usage_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_quota_usage_tenant_key
  ON public.kernel_quota_usage (tenant_id, policy_id, scope_key, window_start);

DROP INDEX IF EXISTS public.idx_kernel_jobs_idem;
CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_jobs_idem_tenant
  ON public.kernel_jobs (tenant_id, kind, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- ---------- 6. 租户前缀索引（列表 / 扫描 / 对账都从这里走） ----------
CREATE INDEX IF NOT EXISTS idx_kernel_instances_tenant_created
  ON public.kernel_instances (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_kernel_instances_tenant_state
  ON public.kernel_instances (tenant_id, scenario_key, state);
CREATE INDEX IF NOT EXISTS idx_kernel_approvals_tenant_pending
  ON public.kernel_approvals (tenant_id, status, deadline_at);
CREATE INDEX IF NOT EXISTS idx_kernel_audit_tenant_seq
  ON public.kernel_audit_events (tenant_id, seq);
CREATE INDEX IF NOT EXISTS idx_kernel_jobs_tenant_due
  ON public.kernel_jobs (tenant_id, status, run_at);
CREATE INDEX IF NOT EXISTS idx_kernel_quota_usage_tenant
  ON public.kernel_quota_usage (tenant_id, policy_id);
CREATE INDEX IF NOT EXISTS idx_kernel_cache_tenant
  ON public.kernel_cache (tenant_id, scenario_key, key_path);
CREATE INDEX IF NOT EXISTS idx_kernel_run_events_tenant
  ON public.kernel_run_events (tenant_id, instance_id, seq);
CREATE INDEX IF NOT EXISTS idx_kernel_resources_tenant
  ON public.kernel_resources (tenant_id, resource_type);
CREATE INDEX IF NOT EXISTS idx_kernel_events_tenant_pending
  ON public.kernel_events (tenant_id, scenario_key, event_key, status, event_time);
CREATE INDEX IF NOT EXISTS idx_shape_a_runs_tenant
  ON public.shape_a_runs (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_shape_b_sessions_tenant
  ON public.shape_b_sessions (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_shape_b_turns_tenant
  ON public.shape_b_turns (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_shape_c_compensations_tenant
  ON public.shape_c_compensations (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_shape_c_steps_tenant
  ON public.shape_c_steps (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_shape_f_batches_tenant
  ON public.shape_f_batches (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_shape_f_items_tenant
  ON public.shape_f_items (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_scn_expense_claims_tenant_instance
  ON public.scn_expense_reimburse_claims (tenant_id, instance_id);
CREATE INDEX IF NOT EXISTS idx_scn_expense_claims_tenant_invoice
  ON public.scn_expense_reimburse_claims (tenant_id, invoice_no);
CREATE INDEX IF NOT EXISTS idx_scn_expense_ledger_tenant_instance
  ON public.scn_expense_reimburse_ledger (tenant_id, instance_id);
