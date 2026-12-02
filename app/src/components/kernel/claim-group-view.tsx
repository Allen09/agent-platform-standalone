'use client';

import { Badge } from '@/components/ui/badge';

/**
 * 报销拆单组：把一次行程的多张票在审批卡上聚合展示。
 *
 * 数据来自内核实例载荷（instance.payload.items）与审批载荷（payload.claim_id），
 * 不读业务表，保持内核与场景的边界。
 */

interface ClaimItemLike {
  invoice_no?: unknown;
  amount_cents?: unknown;
  category?: unknown;
  invoice_date?: unknown;
  seller?: unknown;
}

function toItems(raw: unknown): ClaimItemLike[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is ClaimItemLike => !!item && typeof item === 'object');
}

function numberOrNull(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function money(cents: number | null, currency: string): string {
  if (cents === null) return '—';
  const amount = cents / 100;
  return `${currency === 'CNY' || currency === '' ? '¥' : `${currency} `}${amount.toLocaleString('zh-CN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/** 从 exp_<group>_<序号> 中还原组标识；审批载荷层级不固定，做浅层遍历查找 */
function findGroupId(...sources: unknown[]): string | null {
  const seen = new Set<unknown>();
  const walk = (value: unknown, depth: number): string | null => {
    if (depth > 4 || value === null || value === undefined) return null;
    if (typeof value === 'string') {
      const match = /^exp_(grp_[^_]+)_\d+$/.exec(value);
      return match ? match[1] : null;
    }
    if (typeof value !== 'object' || seen.has(value)) return null;
    seen.add(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      const hit = walk(child, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  for (const source of sources) {
    const hit = walk(source, 0);
    if (hit) return hit;
  }
  return null;
}

export function ClaimGroupView({
  payload,
  instancePayload,
}: {
  payload?: Record<string, unknown>;
  instancePayload?: Record<string, unknown>;
}) {
  const items = toItems(instancePayload?.items);
  if (items.length === 0) return null;

  const currency = String(instancePayload?.currency ?? 'CNY');
  const declaredTotal = numberOrNull(instancePayload?.amount_cents);
  const sum = items.reduce((total, item) => total + (numberOrNull(item.amount_cents) ?? 0), 0);
  const total = declaredTotal ?? sum;
  const groupId = findGroupId(payload, instancePayload);

  return (
    <div className="rounded-md border border-teal-500/40 bg-teal-500/5">
      <div className="flex flex-wrap items-center gap-2 border-b border-teal-500/30 px-3 py-2">
        <Badge className="bg-teal-600 hover:bg-teal-600">报销明细</Badge>
        <span className="text-xs text-muted-foreground">
          共 {items.length} 笔
          {items.length > 1 ? `，已拆 ${items.length} 张单据按组审批` : ''}
        </span>
        <span className="ml-auto text-sm font-medium">{money(total, currency)}</span>
      </div>

      <div className="divide-y divide-teal-500/20">
        {items.map((item, index) => {
          const amount = numberOrNull(item.amount_cents);
          return (
            <div
              key={`${String(item.invoice_no ?? index)}-${index}`}
              className="flex flex-wrap items-center gap-2 px-3 py-1.5 text-xs"
            >
              <span className="w-5 text-muted-foreground">{index + 1}</span>
              <span className="font-mono">{String(item.invoice_no ?? '—')}</span>
              <Badge variant="outline" className="text-[11px]">
                {String(item.category ?? 'other')}
              </Badge>
              {item.seller ? (
                <span className="text-muted-foreground">{String(item.seller)}</span>
              ) : null}
              <span className="ml-auto font-mono">{money(amount, currency)}</span>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-teal-500/30 px-3 py-1.5 text-[11px] text-muted-foreground">
        <span>审批口径：组总额（不是逐笔）</span>
        {groupId ? <span className="font-mono">组 {groupId}</span> : null}
      </div>
    </div>
  );
}
