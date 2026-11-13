-- =============================================================================
-- 014_scn_expense_reimburse.sql
-- 场景包 expense.reimburse 的私有表。
--
-- 硬规则：场景只允许建 scn_<key>_* 表（key 中的 . 换成 _）；不 ALTER 内核表。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.scn_expense_reimburse_claims (
  id TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  employee_user_id TEXT NOT NULL,
  org_unit_id TEXT,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'CNY',
  category TEXT,
  invoice_no TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  policy_decision JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_scn_expense_reimburse_claims_instance
  ON public.scn_expense_reimburse_claims (instance_id);
CREATE INDEX IF NOT EXISTS idx_scn_expense_reimburse_claims_employee
  ON public.scn_expense_reimburse_claims (employee_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scn_expense_reimburse_claims_org
  ON public.scn_expense_reimburse_claims (org_unit_id);
