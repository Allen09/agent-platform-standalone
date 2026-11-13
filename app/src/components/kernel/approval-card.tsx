'use client';

import { useMemo, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

/**
 * 审批卡三列对比（原始值 / 修正后 / 当前值）。
 *
 * 后端在 `payload.card = { original, revised, current }` 里给出三份值；
 * 本组件只负责渲染与收集修正值，提交仍走内核审批决策接口（CAS + 审计 + approval_handler）。
 */

export interface ApprovalCardShape {
  original: Record<string, unknown>;
  revised: Record<string, unknown>;
  current: Record<string, unknown>;
}

export interface ApprovalCardProps {
  card: ApprovalCardShape;
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  disabled?: boolean;
}

const FIELD_LABELS: Record<string, string> = {
  amount_cents: '金额（分）',
  standard_cents: '标准额度（分）',
  currency: '币种',
  category: '类别',
  vendor: '供应商',
  mode: '模式',
  risk_level: '风险等级',
  recommendation: '模型建议',
  subject: '标题/事由',
  quantity: '数量',
  target: '操作对象',
  tenant_id: '租户',
  instance_id: '实例',
};

function labelOf(field: string): string {
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  if (field.endsWith('_cents')) return `${field.slice(0, -6)}（分）`;
  if (field.endsWith('_at')) return `${field.slice(0, -3)}（时间）`;
  if (field.endsWith('_id')) return `${field.slice(0, -3)}（标识）`;
  return field;
}

function display(value: unknown): string {
  if (value === undefined) return '（未设置）';
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function isPrimitive(value: unknown): boolean {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

export function ApprovalCardView({ card, value, onChange, disabled }: ApprovalCardProps) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const fields = useMemo(() => {
    const names = new Set<string>([
      ...Object.keys(card.original ?? {}),
      ...Object.keys(card.revised ?? {}),
      ...Object.keys(card.current ?? {}),
      ...Object.keys(value ?? {}),
    ]);
    return Array.from(names).sort();
  }, [card, value]);

  const setField = (field: string, next: unknown) => {
    onChange({ ...value, [field]: next });
  };

  if (fields.length === 0) {
    return (
      <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
        审批卡为空：该审批没有可对比字段。
      </div>
    );
  }

  return (
    <div className="rounded-md border">
      <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x">
        <div className="p-2">
          <div className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <Badge variant="outline">原始值</Badge>
            <span>提交时</span>
          </div>
          <div className="space-y-2">
            {fields.map((field) => (
              <div key={`original-${field}`} className="text-xs">
                <div className="text-muted-foreground">{labelOf(field)}</div>
                <div className="font-mono break-all">{display(card.original?.[field])}</div>
              </div>
            ))}
          </div>
        </div>

        <div className="p-2 bg-blue-50/40">
          <div className="mb-2 flex items-center gap-2 text-xs font-medium text-blue-700">
            <Badge>修正后（可编辑）</Badge>
          </div>
          <div className="space-y-2">
            {fields.map((field) => {
              const raw = value?.[field];
              const fallback = card.revised?.[field] ?? card.current?.[field] ?? card.original?.[field];
              const current = raw === undefined ? fallback : raw;
              return (
                <div key={`revised-${field}`} className="text-xs space-y-1">
                  <div className="text-muted-foreground">{labelOf(field)}</div>
                  {isPrimitive(current) ? (
                    <Input
                      className="h-8 text-xs"
                      disabled={disabled}
                      value={current === null || current === undefined ? '' : String(current)}
                      onChange={(event) => {
                        const text = event.target.value;
                        if (typeof current === 'number') {
                          const parsed = Number(text);
                          setField(field, Number.isFinite(parsed) ? parsed : text);
                        } else if (typeof current === 'boolean') {
                          setField(field, text === 'true');
                        } else {
                          setField(field, text);
                        }
                      }}
                    />
                  ) : (
                    <Textarea
                      className="min-h-16 font-mono text-[11px]"
                      disabled={disabled}
                      value={typeof current === 'string' ? current : JSON.stringify(current, null, 2)}
                      onChange={(event) => {
                        const text = event.target.value;
                        try {
                          setField(field, JSON.parse(text));
                          setErrors((prev) => {
                            const next = { ...prev };
                            delete next[field];
                            return next;
                          });
                        } catch {
                          setField(field, text);
                          setErrors((prev) => ({ ...prev, [field]: 'JSON 格式不合法' }));
                        }
                      }}
                    />
                  )}
                  {errors[field] && <div className="text-[11px] text-red-600">{errors[field]}</div>}
                </div>
              );
            })}
          </div>
        </div>

        <div className="p-2">
          <div className="mb-2 flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <Badge variant="secondary">当前值</Badge>
            <span>库中现状</span>
          </div>
          <div className="space-y-2">
            {fields.map((field) => (
              <div key={`current-${field}`} className="text-xs">
                <div className="text-muted-foreground">{labelOf(field)}</div>
                <div className="font-mono break-all">{display(card.current?.[field])}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
