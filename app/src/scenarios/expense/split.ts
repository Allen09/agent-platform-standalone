// 报销多明细拆单：把一次行程的 N 张票拆成 N 笔单据，共享一个 claim_group。
//
// 只做确定性规则，不碰数据库：
//   - 明细逐条校验（金额、发票号、条数上限）
//   - 同组不允许重复发票号
//   - 明细合计必须等于声明的总金额（不一致直接拒绝，不静默取信）
//   - 组内类别一致时沿用，混合时记 mixed
// 审批口径按「组总额」判定，而不是逐条判定。

import { randomUUID } from 'node:crypto';
import { KernelError } from '@/kernel/errors';

/** 单次报销允许的最大明细条数 */
export const MAX_CLAIM_ITEMS = 20;

export interface ExpenseClaimItem {
  index: number;
  invoiceNo: string | null;
  amountCents: number;
  category: string;
  invoiceDate: string | null;
  seller: string | null;
}

export interface ClaimSplitPlan {
  items: ExpenseClaimItem[];
  /** 组总额（分） */
  totalCents: number;
  /** 组级类别：全部一致取该值，否则 mixed */
  category: string;
  /** 是否多明细 */
  multi: boolean;
}

function toCents(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed) : null;
  }
  return null;
}

function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 归一化报销输入。
 *
 * 兼容两种形态：
 *   1) input.items = [{ invoice_no, amount_cents, category?, invoice_date?, seller? }, ...]
 *   2) 旧的单票形态：input.amount_cents / input.invoice_no / input.category
 */
export function normalizeExpenseItems(input: Record<string, unknown>): ClaimSplitPlan {
  const rawItems = Array.isArray(input.items) ? input.items : null;
  const declaredTotal = toCents(input.amount_cents);

  if (rawItems && rawItems.length > 0) {
    if (rawItems.length > MAX_CLAIM_ITEMS) {
      throw new KernelError(
        'CLAIM_ITEMS_INVALID',
        `报销明细最多 ${MAX_CLAIM_ITEMS} 条，当前 ${rawItems.length} 条`,
      );
    }

    const items: ExpenseClaimItem[] = rawItems.map((raw, index) => {
      const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      const ordinal = index + 1;
      const amountCents = toCents(source.amount_cents);
      if (amountCents === null || amountCents <= 0) {
        throw new KernelError(
          'CLAIM_ITEMS_INVALID',
          `第 ${ordinal} 条明细金额非法：${String(source.amount_cents ?? '') || '空'}`,
        );
      }
      const invoiceNo = textOf(source.invoice_no);
      if (!invoiceNo) {
        throw new KernelError('CLAIM_ITEMS_INVALID', `第 ${ordinal} 条明细缺少发票号`);
      }
      return {
        index,
        invoiceNo,
        amountCents,
        category: textOf(source.category) ?? 'other',
        invoiceDate: textOf(source.invoice_date),
        seller: textOf(source.seller),
      };
    });

    // 同组重复发票号：同一张票不能拆成两条报
    const seen = new Map<string, number>();
    for (const item of items) {
      const key = item.invoiceNo as string;
      const first = seen.get(key);
      if (first !== undefined) {
        throw new KernelError(
          'CLAIM_ITEMS_INVALID',
          `发票号重复：${key}（第 ${first + 1} 条与第 ${item.index + 1} 条）`,
        );
      }
      seen.set(key, item.index);
    }

    const totalCents = items.reduce((sum, item) => sum + item.amountCents, 0);
    if (declaredTotal !== null && declaredTotal !== totalCents) {
      throw new KernelError(
        'CLAIM_ITEMS_INVALID',
        `明细合计 ${totalCents} 分与申报总额 ${declaredTotal} 分不一致`,
      );
    }

    const categories = new Set(items.map((item) => item.category));
    return {
      items,
      totalCents,
      category: categories.size === 1 ? items[0].category : 'mixed',
      multi: items.length > 1,
    };
  }

  // 单票（旧形态）：不强制发票号，保持与既有调用兼容
  const amountCents = declaredTotal;
  if (amountCents === null || amountCents <= 0) {
    throw new KernelError(
      'CLAIM_ITEMS_INVALID',
      `报销金额必须大于 0，当前：${String(input.amount_cents ?? '') || '空'}`,
    );
  }
  const category = textOf(input.category) ?? 'other';
  const item: ExpenseClaimItem = {
    index: 0,
    invoiceNo: textOf(input.invoice_no),
    amountCents,
    category,
    invoiceDate: textOf(input.invoice_date),
    seller: textOf(input.seller),
  };
  return { items: [item], totalCents: amountCents, category, multi: false };
}

/** 一次行程/一次提交的组标识 */
export function newClaimGroupId(): string {
  return `grp_${randomUUID()}`;
}

/** 组内单据 ID：可读且可反查（exp_<group>_<序号>） */
export function claimIdsForGroup(groupId: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `exp_${groupId}_${index + 1}`);
}
