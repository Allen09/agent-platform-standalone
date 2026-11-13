import { queryDb } from '@/lib/db';
import type { ScenarioToolReadback } from '@/kernel/contracts';
import { draftFingerprint } from '../fingerprint';

function str(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s : null;
}

/**
 * expense.draft_voucher 的回读校验：执行后从库内读回草稿行，
 * 与工具输出逐字段比对；不一致即判失败，由内核进入回退分支。
 *
 * 注意：这里只读回自己场景的表，不读任何别的场景数据。
 */
export const readbackDraftVoucher: ScenarioToolReadback = async ({ ctx, args, output }) => {
  const claimId = str(args.claim_id);
  if (!claimId) {
    return { ok: false, detail: '缺少 claim_id，无法回读草稿' };
  }

  const { rows } = await queryDb<{
    amount_cents: string | number;
    currency: string;
    invoice_no: string | null;
  }>(
    `SELECT amount_cents, currency, invoice_no
     FROM scn_expense_reimburse_claims
     WHERE id = $1 AND tenant_id = $2
     LIMIT 1`,
    [claimId, ctx.tenantId],
  );
  const row = rows[0];
  if (!row) {
    return { ok: false, detail: '写入后未回读到草稿行', observed: { claim_id: claimId } };
  }

  const draft = ((output ?? {}) as { draft?: Record<string, unknown> }).draft ?? {};
  const observed = {
    claim_id: claimId,
    amount_cents: Number(row.amount_cents),
    currency: row.currency,
    invoice_no: row.invoice_no,
    // 与预演同一算法的影响指纹：内核据此核对「预演结果 = 实际执行结果」
    fingerprint: draftFingerprint({
      invoice_no: row.invoice_no,
      amount_cents: Number(row.amount_cents),
      currency: row.currency,
    }),
  };
  const mismatches: string[] = [];
  if (Number(row.amount_cents) !== Number(draft.total_cents)) {
    mismatches.push(`金额不一致：库内 ${row.amount_cents} vs 输出 ${draft.total_cents}`);
  }
  if (row.currency !== (str(draft.currency) ?? 'CNY')) {
    mismatches.push(`币种不一致：库内 ${row.currency} vs 输出 ${draft.currency}`);
  }
  if ((row.invoice_no ?? null) !== str(draft.invoice_no)) {
    mismatches.push(`发票号不一致：库内 ${row.invoice_no} vs 输出 ${draft.invoice_no}`);
  }
  if (mismatches.length > 0) {
    return { ok: false, observed, detail: mismatches.join('；') };
  }
  return { ok: true, observed };
};
