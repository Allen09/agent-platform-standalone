'use client';

import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, RefreshCw, ShieldCheck, Power, ShieldOff } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

interface ApiEnvelope<T> {
  code: number;
  msg?: string;
  data: T;
}

interface ShapeFlag {
  shape: string;
  label: string;
  available: boolean;
  since: string;
  enabled: boolean;
  whitelist_orgs: string[];
  reason: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

interface KillSwitch {
  scope_type: 'scenario' | 'shape' | 'metric';
  scope_key: string;
  enabled: boolean;
  reason: string | null;
  created_at?: string | null;
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store' });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

async function sendJson<T>(url: string, method: 'PATCH', payload: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

function fmt(value: string | null | undefined): string {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

const SCOPE_OPTIONS: Array<{ value: KillSwitch['scope_type']; label: string }> = [
  { value: 'scenario', label: '场景' },
  { value: 'shape', label: '形态' },
  { value: 'metric', label: '指标' },
];

/**
 * 发布开关页：形态开关（shape_flags）+ kill switch（scenario / shape / metric）。
 *
 * 语义：enabled=false 即停用；命中后新实例创建被拒并写审计，在途实例不回溯。
 */
export default function ReleaseControlPage() {
  const [role, setRole] = useState('');
  const [flags, setFlags] = useState<ShapeFlag[]>([]);
  const [switches, setSwitches] = useState<KillSwitch[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [scopeType, setScopeType] = useState<KillSwitch['scope_type']>('shape');
  const [scopeKey, setScopeKey] = useState('');
  const [reason, setReason] = useState('');

  const canWrite = role === 'admin';

  useEffect(() => {
    fetch('/api/v1/auth/me')
      .then((r) => r.json())
      .then((body) => {
        if (body?.code === 0) setRole(body.data?.role ?? '');
      })
      .catch(() => {});
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [shapeData, switchData] = await Promise.all([
        getJson<{ items: ShapeFlag[] }>('/api/v1/kernel/shapes'),
        getJson<{ items: KillSwitch[] }>('/api/v1/kernel/kill-switches'),
      ]);
      setFlags(shapeData.items);
      setSwitches(switchData.items);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleShape = async (flag: ShapeFlag) => {
    setError(null);
    setNotice(null);
    try {
      const data = await sendJson<{ flag: ShapeFlag }>(
        `/api/v1/kernel/shapes/${flag.shape}`,
        'PATCH',
        { enabled: !flag.enabled, whitelist_orgs: flag.whitelist_orgs, reason: flag.reason },
      );
      setNotice(`形态 ${flag.shape} 已${data.flag.enabled ? '启用' : '停用'}`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitSwitch = async (enabled: boolean) => {
    setError(null);
    setNotice(null);
    try {
      await sendJson('/api/v1/kernel/kill-switches', 'PATCH', {
        scope_type: scopeType,
        scope_key: scopeKey.trim(),
        enabled,
        reason: reason.trim() || null,
      });
      setNotice(
        `${scopeType}:${scopeKey.trim()} 已${enabled ? '解除（放行）' : '停用（命中拒绝）'}`,
      );
      setScopeKey('');
      setReason('');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const flipSwitch = async (row: KillSwitch) => {
    setError(null);
    setNotice(null);
    try {
      await sendJson('/api/v1/kernel/kill-switches', 'PATCH', {
        scope_type: row.scope_type,
        scope_key: row.scope_key,
        enabled: !row.enabled,
        reason: row.reason,
      });
      setNotice(
        `${row.scope_type}:${row.scope_key} 已${row.enabled ? '停用' : '解除'}`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="p-6 space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <ShieldCheck className="h-6 w-6 text-blue-500" />
            发布开关
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            形态开关与 kill switch（场景 / 形态 / 指标）；停用后新实例创建被拒并写审计，在途实例不回溯。
          </p>
        </div>
        <Button variant="outline" onClick={() => void load()} disabled={loading}>
          <RefreshCw className={`h-4 w-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </Button>
      </div>

      {notice && (
        <div className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 flex items-center gap-2">
          <AlertCircle className="h-4 w-4" />
          {error}
        </div>
      )}
      {!canWrite && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          当前角色为只读，只能查看开关状态；启停需要管理员权限。
        </div>
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">形态开关（shape_flags）</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>形态</TableHead>
                <TableHead>名称</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>白名单组织</TableHead>
                <TableHead>原因</TableHead>
                <TableHead>更新</TableHead>
                <TableHead>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {flags.map((flag) => (
                <TableRow key={flag.shape}>
                  <TableCell className="font-mono text-xs">{flag.shape}</TableCell>
                  <TableCell>{flag.label}</TableCell>
                  <TableCell>
                    {flag.enabled ? (
                      <Badge variant="outline" className="text-emerald-600">启用</Badge>
                    ) : (
                      <Badge variant="destructive">停用</Badge>
                    )}
                    {!flag.available && (
                      <Badge variant="secondary" className="ml-2">未开放</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    {flag.whitelist_orgs.length > 0 ? flag.whitelist_orgs.join('、') : '-'}
                  </TableCell>
                  <TableCell className="text-xs max-w-[240px] truncate">
                    {flag.reason ?? '-'}
                  </TableCell>
                  <TableCell className="text-xs">
                    {flag.updated_by ?? '-'}
                    <div className="text-[11px] text-muted-foreground">{fmt(flag.updated_at)}</div>
                  </TableCell>
                  <TableCell>
                    <Button
                      size="sm"
                      variant={flag.enabled ? 'outline' : 'default'}
                      disabled={!canWrite}
                      onClick={() => void toggleShape(flag)}
                    >
                      {flag.enabled ? (
                        <>
                          <ShieldOff className="h-3.5 w-3.5 mr-1" />
                          停用
                        </>
                      ) : (
                        <>
                          <Power className="h-3.5 w-3.5 mr-1" />
                          启用
                        </>
                      )}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {flags.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-muted-foreground py-6">
                    暂无形态
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Kill switch（scenario / shape / metric）</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-end gap-2">
            <div>
              <div className="text-xs text-muted-foreground mb-1">作用域</div>
              <select
                className="h-9 rounded-md border bg-background px-3 text-sm"
                value={scopeType}
                onChange={(event) =>
                  setScopeType(event.target.value as KillSwitch['scope_type'])
                }
              >
                {SCOPE_OPTIONS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}（{item.value}）
                  </option>
                ))}
              </select>
            </div>
            <div>
              <div className="text-xs text-muted-foreground mb-1">作用域键</div>
              <Input
                className="h-9 w-64"
                placeholder={
                  scopeType === 'scenario'
                    ? '场景 key，如 expense.reimburse'
                    : scopeType === 'shape'
                      ? '形态，如 B'
                      : '指标，如 runs'
                }
                value={scopeKey}
                onChange={(event) => setScopeKey(event.target.value)}
              />
            </div>
            <div>
              <div className="text-xs text-muted-foreground mb-1">原因（写入审计）</div>
              <Input
                className="h-9 w-64"
                placeholder="如 上线前演练 / 故障止血"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
            <Button
              size="sm"
              variant="destructive"
              disabled={!canWrite || !scopeKey.trim()}
              onClick={() => void submitSwitch(false)}
            >
              <ShieldOff className="h-3.5 w-3.5 mr-1" />
              停用
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!canWrite || !scopeKey.trim()}
              onClick={() => void submitSwitch(true)}
            >
              解除
            </Button>
          </div>

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>作用域</TableHead>
                <TableHead>作用域键</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>原因</TableHead>
                <TableHead>创建时间</TableHead>
                <TableHead>操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {switches.map((row) => (
                <TableRow key={`${row.scope_type}:${row.scope_key}`}>
                  <TableCell className="text-xs">{row.scope_type}</TableCell>
                  <TableCell className="font-mono text-xs">{row.scope_key}</TableCell>
                  <TableCell>
                    {row.enabled ? (
                      <Badge variant="outline" className="text-emerald-600">放行</Badge>
                    ) : (
                      <Badge variant="destructive">停用</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs max-w-[280px] truncate">
                    {row.reason ?? '-'}
                  </TableCell>
                  <TableCell className="text-xs">{fmt(row.created_at)}</TableCell>
                  <TableCell>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canWrite}
                      onClick={() => void flipSwitch(row)}
                    >
                      {row.enabled ? '停用' : '解除'}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
              {switches.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-muted-foreground py-6">
                    暂无 kill switch
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
