import { queryDb } from '@/lib/db';
import type { ScenarioToolHandler } from '@/kernel/contracts';
import { normalizeExpenseItems } from './split';

/** 工具名与 manifest.tools 一一对应 */
export const EXPENSE_TOOL = {
  tripIntake: 'expense.trip_intake',
  invoiceRead: 'expense.invoice_read',
  invoiceValidate: 'expense.invoice_validate',
  duplicateCheck: 'expense.duplicate_check',
  standardCheck: 'expense.standard_check',
  draftVoucher: 'expense.draft_voucher',
} as const;

/** 费用类别报销标准（分）——业务口径，放场景层而非内核 */
export const STANDARD_CENTS: Record<string, number> = {
  travel: 200_000,
  meal: 50_000,
  office: 100_000,
  other: 50_000,
};

const INVOICE_MAX_AGE_DAYS = 180;
export const INVOICE_NO_PATTERN = /^[A-Za-z0-9-]{6,32}$/;

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function str(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s : null;
}

/**
 * 报销场景的工具体。
 *
 * 工具是形态 B 唯一的外部动作面：参数由智能体决策产生，结果进入下一轮决策。
 * 工具内部可以读自己的 scn_ 表（查重），但资源级权限仍由内核 authz 决定。
 */
export const expenseTools: Record<string, ScenarioToolHandler> = {
  /**
   * 行程级入口：把一次行程的多张票归一化为拆单计划。
   * 只做确定性的结构校验与合计，不写任何外部系统；
   * 真正的拆单落库由场景入口（on_enter / on_bounded_review）执行。
   */
  [EXPENSE_TOOL.tripIntake]: async ({ args }) => {
    const plan = normalizeExpenseItems(args);
    return {
      ok: true,
      total_cents: plan.totalCents,
      item_count: plan.items.length,
      multi: plan.multi,
      category: plan.category,
      items: plan.items.map((item) => ({
        index: item.index + 1,
        invoice_no: item.invoiceNo,
        amount_cents: item.amountCents,
        category: item.category,
      })),
    };
  },

  /** 读取发票：真实系统里是调发票平台；这里以提交参数为票据来源 */
  [EXPENSE_TOOL.invoiceRead]: async ({ args }) => {
    const invoiceNo = str(args.invoice_no);
    if (!invoiceNo) {
      return { ok: false, reason: 'MISSING_INVOICE_NO', message: '缺少发票号码，无法读取发票' };
    }
    const amountCents = num(args.amount_cents);
    if (amountCents <= 0) {
      return { ok: false, reason: 'MISSING_INVOICE_AMOUNT', message: '发票金额缺失或非正数' };
    }
    return {
      ok: true,
      invoice: {
        invoice_no: invoiceNo,
        amount_cents: amountCents,
        invoice_date: str(args.invoice_date),
        seller: str(args.seller),
        currency: str(args.currency) ?? 'CNY',
        category: str(args.category) ?? 'other',
      },
    };
  },

  /** 校验票面要素与报销单是否一致 */
  [EXPENSE_TOOL.invoiceValidate]: async ({ args }) => {
    const invoice = (args.invoice ?? {}) as Record<string, unknown>;
    const invoiceNo = str(invoice.invoice_no) ?? '';
    const invoiceAmount = num(invoice.amount_cents);
    const claimAmount = num(args.claim_amount_cents);
    const invoiceDate = str(invoice.invoice_date);

    const hard: string[] = [];
    const warnings: string[] = [];

    if (!INVOICE_NO_PATTERN.test(invoiceNo)) hard.push('发票号码格式不合法');
    if (invoiceAmount <= 0) hard.push('发票金额必须为正数');
    if (claimAmount > 0 && invoiceAmount !== claimAmount) {
      hard.push(`发票金额与报销金额不一致：${invoiceAmount} != ${claimAmount}`);
    }
    if (!invoiceDate) {
      warnings.push('发票日期缺失');
    } else {
      const parsed = new Date(invoiceDate);
      if (Number.isNaN(parsed.getTime())) {
        warnings.push('发票日期格式无法识别');
      } else {
        const ageDays = (Date.now() - parsed.getTime()) / 86_400_000;
        if (ageDays > INVOICE_MAX_AGE_DAYS) hard.push(`发票已超过 ${INVOICE_MAX_AGE_DAYS} 天`);
      }
    }
    if (!str(invoice.seller)) warnings.push('销售方名称缺失');

    return { ok: hard.length === 0, hard_failures: hard, warnings };
  },

  /** 按发票号查重：只看未被驳回的历史单据 */
  [EXPENSE_TOOL.duplicateCheck]: async ({ ctx, args }) => {
    const invoiceNo = str(args.invoice_no);
    if (!invoiceNo) return { ok: false, reason: 'MISSING_INVOICE_NO' };

    const { rows } = await queryDb<{
      id: string;
      instance_id: string;
      status: string;
      created_at: Date | string;
    }>(
      `SELECT id, instance_id, status, created_at
       FROM scn_expense_reimburse_claims
       WHERE invoice_no = $1
         AND instance_id <> $2
         AND tenant_id = $3
         AND status NOT IN ('rejected')
       ORDER BY created_at DESC
       LIMIT 5`,
      [invoiceNo, ctx.instanceId ?? '', ctx.tenantId],
    );

    return {
      ok: true,
      duplicates: rows.map((row) => ({
        claim_id: row.id,
        instance_id: row.instance_id,
        status: row.status,
        created_at: new Date(row.created_at).toISOString(),
      })),
    };
  },

  /** 与类别标准比对 */
  [EXPENSE_TOOL.standardCheck]: async ({ args }) => {
    const category = str(args.category) ?? 'other';
    const amountCents = num(args.amount_cents);
    const standardCents = STANDARD_CENTS[category] ?? STANDARD_CENTS.other;
    return {
      ok: true,
      category,
      amount_cents: amountCents,
      standard_cents: standardCents,
      over_standard: amountCents > standardCents,
    };
  },

  /** 草拟单据：落一条可回读的草稿行；重复调用由内核幂等护栏拦在出口 */
  [EXPENSE_TOOL.draftVoucher]: async ({ ctx, args }) => {
    const category = str(args.category) ?? 'other';
    const amountCents = num(args.amount_cents);
    const currency = str(args.currency) ?? 'CNY';
    const invoiceNo = str(args.invoice_no);
    const claimId = str(args.claim_id);
    const overStandard = args.over_standard === true;

    if (!claimId) {
      return { ok: false, reason: 'MISSING_CLAIM_ID', message: '缺少单据标识，无法生成草稿' };
    }

    // 草稿行是写工具的真实副作用，供内核回读校验；
    // 已存在同号单据（如形态 B 预审前置插入）时不覆盖，避免篡改状态。
    await queryDb(
      `INSERT INTO scn_expense_reimburse_claims
         (id, instance_id, tenant_id, employee_user_id, org_unit_id, amount_cents, currency, category, invoice_no, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft')
       ON CONFLICT (id) DO NOTHING`,
      [
        claimId,
        ctx.instanceId ?? 'kin_tool_direct',
        ctx.tenantId,
        ctx.actor.id,
        null,
        amountCents,
        currency,
        category,
        invoiceNo,
      ],
    );

    const draft = {
      claim_id: claimId,
      invoice_no: invoiceNo,
      category,
      lines: [
        {
          description: `${category} 费用报销`,
          amount_cents: amountCents,
        },
      ],
      total_cents: amountCents,
      currency,
      standard_cents: num(args.standard_cents),
      over_standard: overStandard,
      drafted_at: new Date().toISOString(),
    };
    return { ok: true, draft, requires_manager_approval: overStandard };
  },
};
