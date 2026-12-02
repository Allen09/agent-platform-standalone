-- 多明细拆单：一次报销可以拆成多笔单据，共享 claim_group。
-- item_index 从 1 开始；item_count 为所属组的明细总数。
ALTER TABLE scn_expense_reimburse_claims
  ADD COLUMN IF NOT EXISTS claim_group text,
  ADD COLUMN IF NOT EXISTS item_index integer,
  ADD COLUMN IF NOT EXISTS item_count integer;

CREATE INDEX IF NOT EXISTS idx_scn_expense_claims_group
  ON scn_expense_reimburse_claims (tenant_id, claim_group);

COMMENT ON COLUMN scn_expense_reimburse_claims.claim_group IS '同一行程/同一次提交的拆单组标识；单票单据为 NULL';
COMMENT ON COLUMN scn_expense_reimburse_claims.item_index IS '组内序号，从 1 开始；单票单据为 NULL';
COMMENT ON COLUMN scn_expense_reimburse_claims.item_count IS '组内明细总数；单票单据为 NULL';
