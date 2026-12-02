'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { AlertCircle, ArrowLeft, RefreshCw, ShieldAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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

interface IncidentDetail {
  instance: {
    id: string;
    scenario_key: string;
    scenario_version: string;
    state: string;
    outcome: string | null;
    initiator_user_id: string | null;
    payload: Record<string, unknown>;
    created_at: string | null;
    updated_at: string | null;
    closed_at: string | null;
  };
  events: Array<{
    id: string;
    seq: number;
    type: string;
    name: string;
    payload: Record<string, unknown>;
    duration_ms: number | null;
    created_at: string | null;
  }>;
  audit: Array<{
    id: string;
    seq: number;
    category: string;
    action: string;
    actor_id: string | null;
    actor_role: string | null;
    result: string;
    payload: Record<string, unknown> | null;
    created_at: string | null;
  }>;
  diagnostics: {
    failure: {
      stage: string | null;
      tool: string | null;
      error_code: string | null;
      reason: string | null;
      occurred_at: string | null;
      attempts: number | null;
      action: string;
    } | null;
    dead_letter: {
      in_dlq: boolean;
      jobs: Array<{
        id: string;
        kind: string;
        attempts: number;
        max_attempts: number;
        last_error: string | null;
      }>;
      events: Array<{
        id: string;
        event_key: string;
        attempts: number;
        max_attempts: number;
        last_error: string | null;
      }>;
    };
  };
}

function fmt(value: string | null | undefined): string {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

/**
 * 独立异常详情页（/kernel/incidents/{instanceId}）。
 *
 * 只读聚合三类证据：死信（任务 / 事件）、运行事件、审计链。
 * 数据完全复用 GET /api/v1/kernel/instances/{id}，不新增事实源。
 */
export default function IncidentDetailPage() {
  const params = useParams<{ id: string }>();
  const id = Array.isArray(params?.id) ? params.id[0] : params?.id;
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/v1/kernel/instances/${id}`, { cache: 'no-store' });
      const body = (await response.json().catch(() => null)) as ApiEnvelope<IncidentDetail> | null;
      if (!response.ok || !body || body.code !== 0 || !body.data) {
        throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
      }
      setDetail(body.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const diagnostics = detail?.diagnostics;

  return (
    <div className="p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <ShieldAlert className="h-6 w-6 text-amber-500" />
            异常详情
          </h1>
          <p className="text-sm text-muted-foreground mt-1 font-mono">{id ?? '-'}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" asChild>
            <Link href="/kernel">
              <ArrowLeft className="h-4 w-4 mr-1" />
              返回控制台
            </Link>
          </Button>
          <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`h-4 w-4 mr-1 ${loading ? 'animate-spin' : ''}`} />
            刷新
          </Button>
        </div>
      </div>

      {error && (
        <div className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-800 flex items-center gap-2">
          <AlertCircle className="h-4 w-4" />
          {error}
        </div>
      )}

      {detail && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">实例概况</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">场景</div>
                <div>{detail.instance.scenario_key}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">状态</div>
                <div>
                  <Badge variant="outline">{detail.instance.state}</Badge>
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">结果</div>
                <div>{detail.instance.outcome ?? '-'}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">发起人</div>
                <div className="text-xs">{detail.instance.initiator_user_id ?? '-'}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">创建</div>
                <div className="text-xs">{fmt(detail.instance.created_at)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">更新时间</div>
                <div className="text-xs">{fmt(detail.instance.updated_at)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">关闭时间</div>
                <div className="text-xs">{fmt(detail.instance.closed_at)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">是否进死信</div>
                <div className="text-xs">{diagnostics?.dead_letter.in_dlq ? '是' : '否'}</div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">失败摘要</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">失败环节</div>
                <div className="text-xs">
                  {diagnostics?.failure?.stage ?? '-'}
                  {diagnostics?.failure?.tool ? `（工具 ${diagnostics.failure.tool}）` : ''}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">错误码</div>
                <div className="font-mono text-xs">{diagnostics?.failure?.error_code ?? '-'}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">发生时间</div>
                <div className="text-xs">{fmt(diagnostics?.failure?.occurred_at)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">尝试次数</div>
                <div className="text-xs">{diagnostics?.failure?.attempts ?? '-'}</div>
              </div>
              <div className="col-span-2 md:col-span-4">
                <div className="text-xs text-muted-foreground">可读原因</div>
                <div className="text-xs whitespace-pre-wrap">
                  {diagnostics?.failure?.reason ?? '-'}
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">证据一：死信</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>类型</TableHead>
                    <TableHead>标识</TableHead>
                    <TableHead>尝试</TableHead>
                    <TableHead>最近错误</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(diagnostics?.dead_letter.jobs ?? []).map((job) => (
                    <TableRow key={`job-${job.id}`}>
                      <TableCell className="text-xs">任务 {job.kind}</TableCell>
                      <TableCell className="font-mono text-xs">{job.id}</TableCell>
                      <TableCell className="text-xs">
                        {job.attempts}/{job.max_attempts}
                      </TableCell>
                      <TableCell className="text-xs max-w-[360px] truncate">
                        {job.last_error ?? '-'}
                      </TableCell>
                    </TableRow>
                  ))}
                  {(diagnostics?.dead_letter.events ?? []).map((event) => (
                    <TableRow key={`event-${event.id}`}>
                      <TableCell className="text-xs">死信事件</TableCell>
                      <TableCell className="font-mono text-xs">{event.event_key}</TableCell>
                      <TableCell className="text-xs">
                        {event.attempts}/{event.max_attempts}
                      </TableCell>
                      <TableCell className="text-xs max-w-[360px] truncate">
                        {event.last_error ?? '-'}
                      </TableCell>
                    </TableRow>
                  ))}
                  {(diagnostics?.dead_letter.jobs.length ?? 0) === 0 &&
                    (diagnostics?.dead_letter.events.length ?? 0) === 0 && (
                      <TableRow>
                        <TableCell colSpan={4} className="text-center text-muted-foreground py-6">
                          没有死信记录
                        </TableCell>
                      </TableRow>
                    )}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                证据二：运行事件（{detail.events.length} 条）
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="max-h-80 overflow-auto rounded border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>#</TableHead>
                      <TableHead>类型</TableHead>
                      <TableHead>名称</TableHead>
                      <TableHead>耗时</TableHead>
                      <TableHead>时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {detail.events.map((event) => (
                      <TableRow key={event.id}>
                        <TableCell className="text-xs">{event.seq}</TableCell>
                        <TableCell className="text-xs">{event.type}</TableCell>
                        <TableCell className="text-xs">{event.name}</TableCell>
                        <TableCell className="text-xs">
                          {event.duration_ms === null ? '-' : `${event.duration_ms} ms`}
                        </TableCell>
                        <TableCell className="text-xs">{fmt(event.created_at)}</TableCell>
                      </TableRow>
                    ))}
                    {detail.events.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={5} className="text-center text-muted-foreground py-6">
                          没有运行事件
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                证据三：审计链（{detail.audit.length} 条）
              </CardTitle>
            </CardHeader>
            <CardContent>
              <div className="max-h-96 overflow-auto rounded border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>#</TableHead>
                      <TableHead>分类</TableHead>
                      <TableHead>动作</TableHead>
                      <TableHead>结果</TableHead>
                      <TableHead>操作人</TableHead>
                      <TableHead>时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {detail.audit.map((row) => (
                      <TableRow key={row.id}>
                        <TableCell className="text-xs">{row.seq}</TableCell>
                        <TableCell className="text-xs">{row.category}</TableCell>
                        <TableCell className="text-xs">{row.action}</TableCell>
                        <TableCell className="text-xs">
                          <span
                            className={
                              row.result === 'success'
                                ? 'text-emerald-600'
                                : row.result === 'denied'
                                  ? 'text-amber-600'
                                  : 'text-red-600'
                            }
                          >
                            {row.result}
                          </span>
                        </TableCell>
                        <TableCell className="text-xs">{row.actor_id ?? '-'}</TableCell>
                        <TableCell className="text-xs">{fmt(row.created_at)}</TableCell>
                      </TableRow>
                    ))}
                    {detail.audit.length === 0 && (
                      <TableRow>
                        <TableCell colSpan={6} className="text-center text-muted-foreground py-6">
                          没有审计记录
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
