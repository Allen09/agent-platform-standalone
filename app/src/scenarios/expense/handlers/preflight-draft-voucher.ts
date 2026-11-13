import { queryDb } from '@/lib/db';
import type { PreflightRisk, ScenarioToolPreflight } from '@/kernel/contracts';
import { STANDARD_CENTS } from '../tools';
import { draftFingerprint } from '../fingerprint';

function str(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s : null;
}

/**
 * expense.draft_voucher 的预演（参考实现）。
 *
 * 只做仿真：预期影响、与当前真实状态的差异、风险项、影响指纹。
 * 校验 / 强制 / 留痕由内核负责，场景不决定「要不要预演」。
 */
export const preflightDraftVoucher: ScenarioToolPreflight = async ({ ctx, args }) => {
  const claimId = str(args.claim_id);
  if (!claimId) {
    return { ok: false, detail: '缺少 claim_id，无法预演草稿影响' };
  }

  const amountCents = Number(args.amount_cents ?? 0);
  const currency = str(args.currency) ?? 'CNY';
  const invoiceNo = str(args.invoice_no);
  const category = str(args.category) ?? 'other';
  const standardCents = STANDARD_CENTS[category] ?? STANDARD_CENTS.other;
  const overStandard = amountCents > standardCents;

  const expected = {
    claim_id: claimId,
    invoice_no: invoiceNo,
    amount_cents: amountCents,
    currency,
    category,
    standard_cents: standardCents,
    over_standard: overStandard,
    effect: 'draft_upsert',
  };

  // 差异项：与库内当前草稿行比对（真实状态，不猜）
  const { rows } = await queryDb<{
    amount_cents: string | number;
    currency: string;
    invoice_no: string | null;
    status: string;
  }>(
    `SELECT amount_cents, currency, invoice_no, status
     FROM scn_expense_reimburse_claims
     WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [claimId, ctx.tenantId],
  );
  const current = rows[0] ?? null;
  const diff: Array<Record<string, unknown>> = [];
  if (!current) {
    diff.push({ field: 'record', before: null, after: 'created' });
  } else {
    if (Number(current.amount_cents) !== amountCents) {
      diff.push({ field: 'amount_cents', before: Number(current.amount_cents), after: amountCents });
    }
    if (current.currency !== currency) {
      diff.push({ field: 'currency', before: current.currency, after: currency });
    }
    if ((current.invoice_no ?? null) !== invoiceNo) {
      diff.push({ field: 'invoice_no', before: current.invoice_no, after: invoiceNo });
    }
    if (current.status !== 'draft') {
      diff.push({ field: 'status', before: current.status, after: 'draft', overwrite: false });
    }
  }

  const risks: PreflightRisk[] = [];
  if (overStandard) {
    risks.push({ code: 'OVER_STANDARD', level: 'medium', message: '金额超过类别标准，需人工确认' });
  }
  if (!invoiceNo) {
    risks.push({ code: 'MISSING_INVOICE', level: 'low', message: '缺少发票号，后续查重不可用' });
  }
  if (current && current.status !== 'draft') {
    risks.push({ code: 'EXISTING_RECORD', level: 'medium', message: '同号单据已存在，写入不会覆盖' });
  }

  return {
    ok: true,
    expected,
    diff,
    risks,
    fingerprint: draftFingerprint({ invoice_no: invoiceNo, amount_cents: amountCents, currency }),
  };
};
