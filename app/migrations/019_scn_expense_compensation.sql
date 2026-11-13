-- =============================================================================
-- 019_scn_expense_compensation.sql
-- 报销场景的可回滚副作用账本（形态 C 的演示链路）。
--
-- 说明：这里是「真实可回滚的副作用」——预算占用与凭证登记都以账本行的
-- posted / reverted 状态表达，补偿写反向行，不是把草稿改成已撤销这种半可逆动作。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.scn_expense_reimburse_ledger (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  claim_id TEXT,
  employee_user_id TEXT,
  entry_type TEXT NOT NULL,
  -- posted / reverted
  status TEXT NOT NULL DEFAULT 'posted',
  amount_cents BIGINT NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'CNY',
  -- 同一逻辑科目下的幂等键（重复正向/反向写入不会翻倍）
  idempotency_key TEXT NOT NULL,
  reversal_of TEXT,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_scn_expense_reimburse_ledger_idem
  ON public.scn_expense_reimburse_ledger (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_scn_expense_reimburse_ledger_instance
  ON public.scn_expense_reimburse_ledger (instance_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scn_expense_reimburse_ledger_claim
  ON public.scn_expense_reimburse_ledger (claim_id);
