'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  HelpCircle,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { apiGet } from '@/lib/api';

type Capability = 'backend_enforced' | 'mixed' | 'degraded' | 'unknown';

interface StructuredOutputStat {
  capability: Capability;
  sample_size: number;
  backend_enforced: number;
  local_validation: number;
  not_requested: number;
  degraded_rate: number | null;
  degradation_reasons: Array<{ reason: string; count: number }>;
  last_degraded_at: string | null;
  params_schema: Record<string, number>;
  note: string;
}

interface AnalyticsShape {
  tenant_id: string;
  window: { from: string; to: string };
  structured_output: StructuredOutputStat;
}

const RANGES = [
  { key: '24h', label: '最近 24 小时', hours: 24 },
  { key: '7d', label: '最近 7 天', hours: 24 * 7 },
  { key: '30d', label: '最近 30 天', hours: 24 * 30 },
] as const;

const CAPABILITY_META: Record<
  Capability,
  { label: string; tone: string; icon: typeof CheckCircle2; hint: string }
> = {
  backend_enforced: {
    label: '后端强制',
    tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
    icon: CheckCircle2,
    hint: '所有抽取都由模型服务按 JSON Schema 强制生成',
  },
  mixed: {
    label: '部分降级',
    tone: 'border-amber-500/40 bg-amber-500/10 text-amber-300',
    icon: AlertTriangle,
    hint: '部分请求未能使用结构化输出，已回退本地校验',
  },
  degraded: {
    label: '已降级',
    tone: 'border-red-500/40 bg-red-500/10 text-red-300',
    icon: ShieldAlert,
    hint: '模型服务未按 JSON Schema 强制输出，约束解码未生效',
  },
  unknown: {
    label: '无样本',
    tone: 'border-slate-500/40 bg-slate-500/10 text-slate-300',
    icon: HelpCircle,
    hint: '窗口内没有抽取样本',
  },
};

const PARAMS_SCHEMA_META: Record<string, { label: string; tone: string }> = {
  fixed: { label: 'fixed（已知工具，收敛到该工具 schema）', tone: 'bg-emerald-500' },
  union: { label: 'union（工具未知，anyOf 覆盖全部候选）', tone: 'bg-sky-500' },
  free: { label: 'free（工具不可严格化，未约束 params）', tone: 'bg-slate-500' },
};

function formatTime(value: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
}

function formatRate(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`;
}

export default function DiagnosticsPage() {
  const [range, setRange] = useState<(typeof RANGES)[number]['key']>('7d');
  const [data, setData] = useState<AnalyticsShape | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const hours = RANGES.find((item) => item.key === range)?.hours ?? 24;
    const to = new Date();
    const from = new Date(to.getTime() - hours * 3600 * 1000);
    setLoading(true);
    setError(null);
    try {
      const res = await apiGet<AnalyticsShape>('/kernel/analytics', {
        from: from.toISOString(),
        to: to.toISOString(),
      });
      if (res.code !== 0 || !res.data) {
        setError(res.msg || '加载失败');
        setData(null);
      } else {
        setData(res.data);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '请求失败');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    void load();
  }, [load]);

  const stat = data?.structured_output;
  const meta = CAPABILITY_META[stat?.capability ?? 'unknown'];
  const StatusIcon = meta.icon;

  const paramsSchemaRows = useMemo(() => {
    const source = stat?.params_schema ?? {};
    const entries = Object.keys(PARAMS_SCHEMA_META).map((key) => ({
      key,
      label: PARAMS_SCHEMA_META[key].label,
      tone: PARAMS_SCHEMA_META[key].tone,
      count: Number(source[key] ?? 0),
    }));
    const total = entries.reduce((sum, item) => sum + item.count, 0);
    return { entries, total };
  }, [stat]);

  return (
    <div className="space-y-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">约束解码自检</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            检查提案抽取时 JSON Schema 是否真正由模型服务强制（而非仅本地校验兜底）。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex rounded-md border border-border">
            {RANGES.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setRange(item.key)}
                className={`px-3 py-1.5 text-xs transition-colors ${
                  range === item.key
                    ? 'bg-primary/15 text-primary'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`mr-1 h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
        </div>
      </div>

      {error ? (
        <Card>
          <CardContent className="flex items-center gap-2 p-4 text-sm text-red-300">
            <AlertTriangle className="h-4 w-4" />
            {error}
          </CardContent>
        </Card>
      ) : null}

      <Card className="border-border/60">
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-base">
            <Activity className="h-4 w-4 text-primary" />
            当前能力状态
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Badge variant="outline" className={`gap-1 border ${meta.tone}`}>
              <StatusIcon className="h-3.5 w-3.5" />
              {meta.label}
            </Badge>
            <span className="text-sm text-muted-foreground">{meta.hint}</span>
          </div>
          <p className="text-sm text-muted-foreground">{stat?.note ?? '加载中…'}</p>
          {data ? (
            <p className="text-xs text-muted-foreground">
              统计窗口 {formatTime(data.window.from)} ~ {formatTime(data.window.to)} · 租户 {data.tenant_id}
            </p>
          ) : null}
        </CardContent>
      </Card>

      <div className="grid gap-3 md:grid-cols-4">
        {[
          { label: '抽取尝试', value: stat?.sample_size ?? 0, tone: 'text-foreground' },
          { label: '后端强制', value: stat?.backend_enforced ?? 0, tone: 'text-emerald-300' },
          { label: '降级本地校验', value: stat?.local_validation ?? 0, tone: 'text-amber-300' },
          { label: '降级率', value: formatRate(stat?.degraded_rate ?? null), tone: 'text-sky-300' },
        ].map((item) => (
          <Card key={item.label} className="border-border/60">
            <CardContent className="p-4">
              <div className="text-xs text-muted-foreground">{item.label}</div>
              <div className={`mt-1 text-2xl font-semibold ${item.tone}`}>{item.value}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <Card className="border-border/60">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">降级原因</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            {stat?.degradation_reasons?.length ? (
              stat.degradation_reasons.map((item) => (
                <div
                  key={item.reason}
                  className="flex items-start justify-between gap-3 rounded-md border border-border/50 px-3 py-2"
                >
                  <span className="text-muted-foreground">{item.reason}</span>
                  <span className="shrink-0 font-medium">{item.count}</span>
                </div>
              ))
            ) : (
              <p className="text-muted-foreground">窗口内没有降级记录。</p>
            )}
            <p className="pt-1 text-xs text-muted-foreground">
              最近一次降级：{formatTime(stat?.last_degraded_at ?? null)}
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/60">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">params 生成期约束</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            {paramsSchemaRows.total === 0 ? (
              <p className="text-muted-foreground">窗口内没有带该字段的抽取样本（仅新版本产生的记录会统计）。</p>
            ) : (
              paramsSchemaRows.entries.map((item) => {
                const percent = paramsSchemaRows.total === 0 ? 0 : (item.count / paramsSchemaRows.total) * 100;
                return (
                  <div key={item.key} className="space-y-1">
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-muted-foreground">{item.label}</span>
                      <span className="font-medium">
                        {item.count} · {percent.toFixed(0)}%
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div className={`h-full ${item.tone}`} style={{ width: `${percent}%` }} />
                    </div>
                  </div>
                );
              })
            )}
            <p className="pt-1 text-xs text-muted-foreground">
              free 表示工具入参无法在不改变语义的前提下严格化（空对象 / additionalProperties: true），此时 params 仅靠本地校验。
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
