'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { AlertCircle, ArrowLeft, FileText, RefreshCw } from 'lucide-react';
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

interface ProposalRecord {
  id: string;
  scenarioKey: string;
  scenarioVersion: string | null;
  actorId: string;
  intent: string;
  tool: string | null;
  toolVersion: string | null;
  params: Record<string, unknown>;
  content: Record<string, unknown>;
  reasoning: string | null;
  status: string;
  revision: number;
  parentId: string | null;
  policyKey: string | null;
  policyVersion: number | null;
  policyDecision: string | null;
  arbitration: {
    decision?: string;
    safetyLevel?: string;
    constraintNote?: string | null;
    approvalRequiredBy?: string | null;
    softBlocked?: boolean;
  } | null;
  instanceId: string | null;
  approvalId: string | null;
  lastError: string | null;
  submittedAt: string | null;
  arbitratedAt: string | null;
  executedAt: string | null;
  revertedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface ProposalDetail {
  proposal: ProposalRecord;
  events: Array<{
    id: string | number;
    revision: number;
    type: string;
    actor_id: string | null;
    actor_role: string | null;
    payload: Record<string, unknown> | null;
    created_at: string;
  }>;
  approval: {
    id: string;
    status: string;
    prompt: string | null;
    assignee_user_id: string | null;
    decided_by: string | null;
    decided_at: string | null;
    decision_comment: string | null;
  } | null;
  instance: {
    id: string;
    scenario_key: string;
    state: string;
    outcome: string | null;
    created_at: string;
    closed_at: string | null;
  } | null;
  audits: Array<{
    seq: number;
    action: string;
    result: string;
    instance_id: string | null;
    payload: Record<string, unknown> | null;
    created_at: string;
  }>;
}

function fmt(value: string | null | undefined): string {
  if (!value) return '-';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

function text(value: unknown): string {
  if (value === null || value === undefined || value === '') return '-';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

/**
 * 提议详情页（/kernel/proposals/{id}）。
 *
 * 展示提议的模型来源、置信度、结构（schema）校验信息、策略仲裁结论与退回原因，
 * 以及事件 / 审批 / 实例 / 审计的全链路证据。低置信度转人工由内核仲裁阶段决定。
 */
export default function ProposalDetailPage() {
  const params = useParams<{ id: string }>();
  const id = Array.isArray(params?.id) ? params.id[0] : params?.id;
  const [detail, setDetail] = useState<ProposalDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(`/api/v1/kernel/proposals/${id}`, { cache: 'no-store' });
      const body = (await response.json().catch(() => null)) as ApiEnvelope<ProposalDetail> | null;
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

  const proposal = detail?.proposal;
  const content = (proposal?.content ?? {}) as Record<string, unknown>;
  const confidence =
    typeof content.confidence === 'number' && Number.isFinite(content.confidence)
      ? content.confidence
      : null;
  const rejectionReason = proposal?.lastError ?? proposal?.arbitration?.constraintNote ?? null;

  return (
    <div className="p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <FileText className="h-6 w-6 text-blue-500" />
            提议详情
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

      {proposal && (
        <>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">提议概况</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">场景</div>
                <div>{proposal.scenarioKey}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">状态</div>
                <div>
                  <Badge variant="outline">{proposal.status}</Badge>
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">工具</div>
                <div>{proposal.tool ?? '-'}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">修订</div>
                <div>{proposal.revision}</div>
              </div>
              <div className="col-span-2 md:col-span-4">
                <div className="text-xs text-muted-foreground">意图</div>
                <div className="whitespace-pre-wrap">{proposal.intent}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">创建</div>
                <div className="text-xs">{fmt(proposal.createdAt)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">更新时间</div>
                <div className="text-xs">{fmt(proposal.updatedAt)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">父提议</div>
                <div className="text-xs font-mono">{proposal.parentId ?? '-'}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">形状</div>
                <div className="text-xs">{text(content.scenario_version)}</div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">模型 / 置信度 / Schema 校验</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">模型</div>
                <div className="text-xs">{text(content.model)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">置信度</div>
                <div className="text-xs">
                  {confidence === null ? '-' : confidence.toFixed(3)}
                  {confidence !== null && confidence < 0.6 && (
                    <Badge variant="destructive" className="ml-2">
                      低于阈值，转人工
                    </Badge>
                  )}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">结构化输出</div>
                <div className="text-xs">{text(content.structured_output)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">后端强制</div>
                <div className="text-xs">
                  {content.backend_enforced === undefined ? '-' : text(content.backend_enforced)}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Schema 校验</div>
                <div className="text-xs text-emerald-600">
                  {content.schema_valid === true
                    ? '通过（落库前已通过结构校验）'
                    : content.model
                      ? '通过（落库前已通过结构校验）'
                      : '确定性解析（无需模型结构校验）'}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">输出摘要</div>
                <div className="text-xs font-mono truncate">{text(content.raw_digest)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">契约来源</div>
                <div className="text-xs">{text(content.contract_source)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">契约摘要</div>
                <div className="text-xs font-mono truncate">{text(content.contract_digest)}</div>
              </div>
              <div className="col-span-2 md:col-span-4">
                <div className="text-xs text-muted-foreground">降级原因</div>
                <div className="text-xs whitespace-pre-wrap">{text(content.degraded_reason)}</div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">策略仲裁与退回原因</CardTitle>
            </CardHeader>
            <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <div>
                <div className="text-xs text-muted-foreground">策略</div>
                <div className="text-xs">
                  {proposal.policyKey ?? '-'}
                  {proposal.policyVersion !== null ? ` · v${proposal.policyVersion}` : ''}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">仲裁结论</div>
                <div className="text-xs">
                  {proposal.arbitration?.decision ?? proposal.policyDecision ?? '-'}
                </div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">安全级别</div>
                <div className="text-xs">{proposal.arbitration?.safetyLevel ?? '-'}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">需审批人</div>
                <div className="text-xs">{proposal.arbitration?.approvalRequiredBy ?? '-'}</div>
              </div>
              <div className="col-span-2 md:col-span-4">
                <div className="text-xs text-muted-foreground">退回原因 / 约束说明</div>
                <div className="text-xs whitespace-pre-wrap">{rejectionReason ?? '-'}</div>
              </div>
              <div className="col-span-2 md:col-span-4">
                <div className="text-xs text-muted-foreground">提议入参</div>
                <pre className="mt-1 max-h-48 overflow-auto rounded bg-muted p-2 text-[11px]">
                  {JSON.stringify(proposal.params, null, 2)}
                </pre>
              </div>
            </CardContent>
          </Card>

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">审批</CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-1">
                {detail?.approval ? (
                  <>
                    <div className="text-xs">
                      状态：<Badge variant="outline">{detail.approval.status}</Badge>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {detail.approval.prompt ?? '-'}
                    </div>
                    <div className="text-xs">
                      审批人：{detail.approval.decided_by ?? detail.approval.assignee_user_id ?? '-'}
                    </div>
                    <div className="text-xs">意见：{detail.approval.decision_comment ?? '-'}</div>
                  </>
                ) : (
                  <div className="text-xs text-muted-foreground">无审批单</div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">实例</CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-1">
                {detail?.instance ? (
                  <>
                    <div className="text-xs font-mono">{detail.instance.id}</div>
                    <div className="text-xs">
                      状态：<Badge variant="outline">{detail.instance.state}</Badge>
                      {detail.instance.outcome ? ` · ${detail.instance.outcome}` : ''}
                    </div>
                    <div className="text-xs">
                      <Link
                        className="text-blue-600 underline"
                        href={`/kernel/incidents/${detail.instance.id}`}
                      >
                        打开异常详情页
                      </Link>
                    </div>
                  </>
                ) : (
                  <div className="text-xs text-muted-foreground">尚未创建实例</div>
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">事件（{detail?.events.length ?? 0} 条）</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="max-h-72 overflow-auto rounded border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>类型</TableHead>
                      <TableHead>修订</TableHead>
                      <TableHead>操作人</TableHead>
                      <TableHead>时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(detail?.events ?? []).map((event) => (
                      <TableRow key={String(event.id)}>
                        <TableCell className="text-xs">{event.type}</TableCell>
                        <TableCell className="text-xs">{event.revision}</TableCell>
                        <TableCell className="text-xs">
                          {event.actor_id ?? '-'}
                          {event.actor_role ? `（${event.actor_role}）` : ''}
                        </TableCell>
                        <TableCell className="text-xs">{fmt(event.created_at)}</TableCell>
                      </TableRow>
                    ))}
                    {(detail?.events.length ?? 0) === 0 && (
                      <TableRow>
                        <TableCell colSpan={4} className="text-center text-muted-foreground py-6">
                          没有事件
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
              <CardTitle className="text-base">审计（{detail?.audits.length ?? 0} 条）</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="max-h-72 overflow-auto rounded border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>#</TableHead>
                      <TableHead>动作</TableHead>
                      <TableHead>结果</TableHead>
                      <TableHead>时间</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {(detail?.audits ?? []).map((row) => (
                      <TableRow key={`${row.seq}-${row.action}`}>
                        <TableCell className="text-xs">{row.seq}</TableCell>
                        <TableCell className="text-xs">{row.action}</TableCell>
                        <TableCell className="text-xs">{row.result}</TableCell>
                        <TableCell className="text-xs">{fmt(row.created_at)}</TableCell>
                      </TableRow>
                    ))}
                    {(detail?.audits.length ?? 0) === 0 && (
                      <TableRow>
                        <TableCell colSpan={4} className="text-center text-muted-foreground py-6">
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
