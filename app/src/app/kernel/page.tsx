'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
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
import { AlertCircle, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';
import { ApprovalCardView, type ApprovalCardShape } from '@/components/kernel/approval-card';
import { ClaimGroupView } from '@/components/kernel/claim-group-view';

interface ApiEnvelope<T> {
  code: number;
  msg?: string;
  data: T;
}

interface InstanceRow {
  id: string;
  scenario_key: string;
  scenario_version: string;
  state: string;
  outcome: string | null;
  initiator_user_id: string | null;
  org_unit_id: string | null;
  pending_approvals: number;
  created_at: string | null;
  closed_at: string | null;
}

interface InstanceDiagnostics {
  failure: {
    stage: string | null;
    tool: string | null;
    error_code: string | null;
    reason: string | null;
    occurred_at: string | null;
    attempts: number | null;
    action: string;
    audit_seq: number;
  } | null;
  retry: {
    tool_attempts: number | null;
    job_attempts: number;
    job_max_attempts: number;
    next_retry_at: string | null;
    queued_jobs: number;
    dead_jobs: number;
    failed_items: number;
    jobs: Array<{
      id: string;
      kind: string;
      status: string;
      attempts: number;
      max_attempts: number;
      next_run_at: string | null;
      last_error: string | null;
      finished_at: string | null;
    }>;
  };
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
  compensation: {
    triggered: boolean;
    completed: boolean;
    failed: boolean;
    reason: string | null;
    steps: unknown[];
  };
  safe_revert: {
    triggered: boolean;
    target: string | null;
    status: string | null;
    failed_step_id: string | null;
    reason: string | null;
    started_at: string | null;
    finished_at: string | null;
    error: string | null;
  };
  timeline: Array<{
    seq: number;
    at: string | null;
    category: string;
    action: string;
    result: string;
    actor_id: string | null;
    actor_role: string | null;
    summary: string | null;
  }>;
}

interface InstanceDetail {
  instance: InstanceRow & { payload: Record<string, unknown>; updated_at: string | null };
  shape_a_runs: Array<{ id: string; step_id: string; run_id: string; status: string }>;
  shape_b: {
    sessions: Array<{
      id: string;
      status: string;
      stop_reason: string | null;
      steps: number;
      tool_calls: number;
      cost_units: number;
    }>;
    turns: Array<{
      id: string;
      turn: number;
      action: string;
      tool_name: string | null;
      decision: string;
      stop_reason: string | null;
    }>;
  };
  planner: {
    plans: Array<{
      id: string;
      goal: string;
      status: string;
      stop_reason: string | null;
      plan_count: number;
      attempts: number;
      replans: number;
      steps: number;
      tool_calls: number;
      cost_units: number;
      duration_ms: number;
      approval_id: string | null;
      pending_step_id: string | null;
      error: string | null;
      created_at: string | null;
    }>;
    steps: Array<{
      id: string;
      plan_id: string;
      attempt: number;
      step_id: string;
      title: string | null;
      status: string;
      stop_reason: string | null;
      session_id: string | null;
      steps: number;
      tool_calls: number;
      cost_units: number;
      duration_ms: number;
      output: unknown;
      error: string | null;
      approval_id: string | null;
      compensation_id: string | null;
      compensation_status: string | null;
      compensation_error: string | null;
      created_at: string | null;
    }>;
  };
  shape_d: {
    events: Array<{
      id: string;
      event_key: string;
      status: string;
      attempts: number;
      last_error: string | null;
    }>;
  };
  audit: Array<{
    id: string;
    seq: number;
    category: string;
    action: string;
    actor_id: string | null;
    result: string;
    created_at: string | null;
  }>;
  events: Array<{ id: string; seq: number; type: string; name: string; created_at: string | null }>;
  diagnostics: InstanceDiagnostics;
}

interface PendingApproval {
  id: string;
  instance_id: string;
  scenario_key: string;
  run_id: string;
  node_id: string;
  prompt: string | null;
  assignee_user_id: string | null;
  draft_version: number;
  deadline_at: string | null;
  payload?: { card?: ApprovalCardShape } & Record<string, unknown>;
  instance: { state: string; outcome: string | null; payload: Record<string, unknown> };
}

interface DeadEvent {
  id: string;
  scenario_key: string;
  event_key: string;
  status: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  result: Record<string, unknown> | null;
  instance_id: string | null;
  consumed_by_instance_id: string | null;
  created_at: string | null;
}

interface FailedJob {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  instance_id: string | null;
  updated_at: string | null;
}

interface QuotaItem {
  policy_id: string;
  scenario_key: string;
  metric: string;
  scope_type: string;
  scope_key: string | null;
  window: string;
  window_start: string;
  limit: number;
  action: string;
  used: number;
  remaining: number;
}

type Tab = 'instances' | 'approvals' | 'dlq';

function fmt(value: string | null): string {
  if (!value) return '-';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: 'no-store' });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

async function postJson<T>(url: string, payload?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload ?? {}),
  });
  const body = (await response.json().catch(() => null)) as ApiEnvelope<T> | null;
  if (!response.ok || !body || body.code !== 0) {
    throw new Error(body?.msg ?? `请求失败（HTTP ${response.status}）`);
  }
  return body.data;
}

const STATE_OPTIONS = [
  '',
  'created',
  'running',
  'awaiting_approval',
  'approved',
  'succeeded',
  'failed',
  'cancelled',
];

export default function KernelConsolePage() {
  const [tab, setTab] = useState<Tab>('instances');
  const [role, setRole] = useState<string>('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const [instances, setInstances] = useState<InstanceRow[]>([]);
  const [instanceTotal, setInstanceTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [stateFilter, setStateFilter] = useState('');
  const [scenarioFilter, setScenarioFilter] = useState('');
  const [detail, setDetail] = useState<InstanceDetail | null>(null);

  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [approvalScenarioFilter, setApprovalScenarioFilter] = useState('');
  /** 每张审批卡的修正值草稿（key = approval.id） */
  const [revisedByApproval, setRevisedByApproval] = useState<
    Record<string, Record<string, unknown>>
  >({});

  const [deadEvents, setDeadEvents] = useState<DeadEvent[]>([]);
  const [failedJobs, setFailedJobs] = useState<FailedJob[]>([]);

  const [quota, setQuota] = useState<QuotaItem[]>([]);

  const canWrite = role !== '' && role !== 'viewer';
  const pageSize = 10;

  useEffect(() => {
    fetch('/api/v1/auth/me')
      .then((r) => r.json())
      .then((body) => {
        if (body?.code === 0) setRole(body.data?.role ?? '');
      })
      .catch(() => {});
  }, []);

  const loadInstances = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
    if (stateFilter) params.set('state', stateFilter);
    if (scenarioFilter.trim()) params.set('scenario_key', scenarioFilter.trim());
    const data = await getJson<{ items: InstanceRow[]; total: number }>(
      `/api/v1/kernel/instances?${params.toString()}`,
    );
    setInstances(data.items);
    setInstanceTotal(data.total);
  }, [page, stateFilter, scenarioFilter]);

  const loadApprovals = useCallback(async () => {
    const params = new URLSearchParams({ page: '1', page_size: '50' });
    if (approvalScenarioFilter.trim()) params.set('scenario_key', approvalScenarioFilter.trim());
    const data = await getJson<{ items: PendingApproval[] }>(
      `/api/v1/kernel/approvals/pending?${params.toString()}`,
    );
    setApprovals(data.items);
  }, [approvalScenarioFilter]);

  const loadDlq = useCallback(async () => {
    const [events, jobs] = await Promise.all([
      getJson<{ items: DeadEvent[] }>('/api/v1/kernel/events?status=dead&page_size=50'),
      getJson<{ items: FailedJob[] }>('/api/v1/kernel/jobs?status=dead,failed&page_size=50'),
    ]);
    setDeadEvents(events.items);
    setFailedJobs(jobs.items);
  }, []);

  const loadQuota = useCallback(async () => {
    const data = await getJson<{ items: QuotaItem[] }>('/api/v1/kernel/quota');
    setQuota(data.items);
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      if (tab === 'instances') {
        await Promise.all([loadInstances(), loadQuota()]);
      } else if (tab === 'approvals') {
        await loadApprovals();
      } else {
        await loadDlq();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [tab, loadInstances, loadQuota, loadApprovals, loadDlq]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openDetail = async (id: string) => {
    setError(null);
    try {
      setDetail(await getJson<InstanceDetail>(`/api/v1/kernel/instances/${id}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const decide = async (
    approval: PendingApproval,
    decision: 'approved' | 'rejected',
    revised?: Record<string, unknown>,
  ) => {
    setError(null);
    setNotice(null);
    try {
      await postJson(`/api/v1/kernel/approvals/${approval.id}/decide`, {
        decision,
        expected_version: approval.draft_version,
        revised: revised ?? {},
      });
      setNotice(
        `审批已提交：${decision === 'approved' ? '通过' : '拒绝'}（${approval.node_id}）${
          approval.payload?.card ? '，修正值已写回审批卡' : ''
        }`,
      );
      setRevisedByApproval((current) => {
        const next = { ...current };
        delete next[approval.id];
        return next;
      });
      await loadApprovals();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const replayEvent = async (event: DeadEvent) => {
    setError(null);
    setNotice(null);
    try {
      const data = await postJson<{ replay_count: number; status: string }>(
        `/api/v1/kernel/events/${event.id}/replay`,
      );
      setNotice(`事件已重投：${event.id} → ${data.status}（第 ${data.replay_count} 次重投）`);
      await loadDlq();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const discardEvent = async (event: DeadEvent) => {
    const reason = window.prompt('丢弃原因（写入审计）', 'operator_confirmed_unrecoverable');
    if (reason === null) return;
    setError(null);
    setNotice(null);
    try {
      await postJson(`/api/v1/kernel/events/${event.id}/discard`, { reason });
      setNotice(`事件已丢弃：${event.id} → skipped`);
      await loadDlq();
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
            治理内核控制台
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            实例、审批待办与死信处置；所有处置动作写内核审计，viewer 只读。
          </p>
        </div>
        <Button variant="outline" onClick={() => void refresh()} disabled={loading}>
          <RefreshCw className={`h-4 w-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
          刷新
        </Button>
      </div>

      <div className="flex gap-2">
        {(
          [
            ['instances', `实例列表${instanceTotal ? `（${instanceTotal}）` : ''}`],
            ['approvals', `审批待办${approvals.length ? `（${approvals.length}）` : ''}`],
            ['dlq', `死信处置${deadEvents.length ? `（${deadEvents.length}）` : ''}`],
          ] as Array<[Tab, string]>
        ).map(([key, label]) => (
          <Button
            key={key}
            size="sm"
            variant={tab === key ? 'default' : 'outline'}
            onClick={() => setTab(key)}
          >
            {label}
          </Button>
        ))}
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

      {tab === 'instances' && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {quota.length === 0 && (
              <Card>
                <CardContent className="p-4 text-sm text-muted-foreground">
                  当前配额窗口暂无用量记录
                </CardContent>
              </Card>
            )}
            {quota.map((item, index) => (
              <Card key={`${item.policy_id}-${item.scope_key ?? index}`}>
                <CardHeader className="pb-2">
                  <CardTitle className="text-sm">
                    {item.metric} · {item.window} · {item.scope_type}
                    {item.scope_key ? `（${item.scope_key}）` : ''}
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-sm">
                  <div className="text-2xl font-semibold">
                    {item.used}
                    <span className="text-muted-foreground text-base"> / {item.limit}</span>
                  </div>
                  <div className="text-xs text-muted-foreground mt-1">
                    剩余 {item.remaining} · {item.action} · 窗口起点 {fmt(item.window_start)}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">实例列表</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <select
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                  value={stateFilter}
                  onChange={(event) => {
                    setPage(1);
                    setStateFilter(event.target.value);
                  }}
                >
                  {STATE_OPTIONS.map((state) => (
                    <option key={state || 'all'} value={state}>
                      {state || '全部状态'}
                    </option>
                  ))}
                </select>
                <Input
                  className="h-9 w-64"
                  placeholder="场景 key（如 expense.claim）"
                  value={scenarioFilter}
                  onChange={(event) => {
                    setPage(1);
                    setScenarioFilter(event.target.value);
                  }}
                />
              </div>

              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>实例</TableHead>
                    <TableHead>场景</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>结果</TableHead>
                    <TableHead>发起人</TableHead>
                    <TableHead>待审批</TableHead>
                    <TableHead>创建时间</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {instances.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={8} className="text-center text-muted-foreground py-6">
                        没有可见实例
                      </TableCell>
                    </TableRow>
                  )}
                  {instances.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="font-mono text-xs">{row.id.slice(0, 14)}…</TableCell>
                      <TableCell>{row.scenario_key}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{row.state}</Badge>
                      </TableCell>
                      <TableCell>{row.outcome ?? '-'}</TableCell>
                      <TableCell className="text-xs">{row.initiator_user_id ?? '-'}</TableCell>
                      <TableCell>
                        {row.pending_approvals > 0 ? (
                          <Badge>{row.pending_approvals}</Badge>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                      <TableCell className="text-xs">{fmt(row.created_at)}</TableCell>
                      <TableCell>
                        <Button size="sm" variant="outline" onClick={() => void openDetail(row.id)}>
                          详情
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>

              <div className="flex items-center justify-between text-sm">
                <span className="text-muted-foreground">
                  第 {page} 页 · 共 {instanceTotal} 条
                </span>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={page <= 1}
                    onClick={() => setPage((value) => Math.max(value - 1, 1))}
                  >
                    上一页
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={page * pageSize >= instanceTotal}
                    onClick={() => setPage((value) => value + 1)}
                  >
                    下一页
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>

          {detail && (
            <Card>
              <CardHeader className="pb-2 flex flex-row items-center justify-between">
                <CardTitle className="text-base">
                  实例详情 · <span className="font-mono text-xs">{detail.instance.id}</span>
                </CardTitle>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="outline" asChild>
                    <Link href={`/kernel/incidents/${detail.instance.id}`}>异常详情</Link>
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setDetail(null)}>
                    关闭
                  </Button>
                </div>
              </CardHeader>
              <CardContent className="space-y-4 text-sm">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  <div>
                    <div className="text-xs text-muted-foreground">状态</div>
                    <div>{detail.instance.state}</div>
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
                    <div className="text-xs text-muted-foreground">更新时间</div>
                    <div className="text-xs">{fmt(detail.instance.updated_at)}</div>
                  </div>
                </div>

                <div className="rounded-lg border">
                  <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-2">
                    <span className="text-sm font-medium">异常详情</span>
                    {detail.diagnostics.failure ? (
                      <Badge variant="destructive">失败</Badge>
                    ) : (
                      <Badge variant="secondary">无失败记录</Badge>
                    )}
                    {detail.diagnostics.dead_letter.in_dlq && <Badge>已进死信</Badge>}
                    {detail.diagnostics.compensation.triggered && (
                      <Badge variant="outline">补偿已触发</Badge>
                    )}
                    {detail.diagnostics.safe_revert.triggered && (
                      <Badge variant="outline">安全回退已触发</Badge>
                    )}
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3 px-3 py-3">
                    <div>
                      <div className="text-xs text-muted-foreground">失败环节</div>
                      <div className="text-xs">
                        {detail.diagnostics.failure?.stage ?? '-'}
                        {detail.diagnostics.failure?.tool
                          ? `（工具 ${detail.diagnostics.failure.tool}）`
                          : ''}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">错误码</div>
                      <div className="font-mono text-xs">
                        {detail.diagnostics.failure?.error_code ?? '-'}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">发生时间</div>
                      <div className="text-xs">{fmt(detail.diagnostics.failure?.occurred_at ?? null)}</div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">重试次数</div>
                      <div className="text-xs">
                        {detail.diagnostics.retry.tool_attempts ??
                          detail.diagnostics.retry.job_attempts}
                        {detail.diagnostics.retry.job_max_attempts > 0
                          ? ` / ${detail.diagnostics.retry.job_max_attempts}`
                          : ''}
                        {detail.diagnostics.retry.queued_jobs > 0
                          ? `（排队 ${detail.diagnostics.retry.queued_jobs}）`
                          : ''}
                      </div>
                    </div>
                    <div className="col-span-2 md:col-span-4">
                      <div className="text-xs text-muted-foreground">可读原因</div>
                      <div className="text-xs whitespace-pre-wrap">
                        {detail.diagnostics.failure?.reason ?? '-'}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">下次重试</div>
                      <div className="text-xs">{fmt(detail.diagnostics.retry.next_retry_at)}</div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">是否已进死信</div>
                      <div className="text-xs">{detail.diagnostics.dead_letter.in_dlq ? '是' : '否'}</div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">补偿</div>
                      <div className="text-xs">
                        {!detail.diagnostics.compensation.triggered
                          ? '未触发'
                          : detail.diagnostics.compensation.failed
                            ? '已触发 · 失败'
                            : detail.diagnostics.compensation.completed
                              ? '已触发 · 完成'
                              : '已触发 · 进行中'}
                      </div>
                    </div>
                    <div>
                      <div className="text-xs text-muted-foreground">安全回退</div>
                      <div className="text-xs">
                        {detail.diagnostics.safe_revert.triggered
                          ? `${detail.diagnostics.safe_revert.target ?? '-'} · ${
                              detail.diagnostics.safe_revert.status ?? '进行中'
                            }`
                          : '未触发'}
                      </div>
                    </div>
                    {detail.diagnostics.retry.failed_items > 0 && (
                      <div>
                        <div className="text-xs text-muted-foreground">失败条目</div>
                        <div className="text-xs">{detail.diagnostics.retry.failed_items}</div>
                      </div>
                    )}
                    {detail.diagnostics.safe_revert.reason && (
                      <div className="col-span-2 md:col-span-4">
                        <div className="text-xs text-muted-foreground">安全回退原因</div>
                        <div className="text-xs whitespace-pre-wrap">
                          {detail.diagnostics.safe_revert.reason}
                        </div>
                      </div>
                    )}
                  </div>
                  {(detail.diagnostics.retry.jobs.length > 0 ||
                    detail.diagnostics.dead_letter.events.length > 0) && (
                    <div className="border-t px-3 py-2 space-y-1">
                      {detail.diagnostics.retry.jobs.map((job) => (
                        <div key={job.id} className="text-[11px] text-muted-foreground">
                          任务 {job.kind} · {job.status} · 尝试 {job.attempts}/{job.max_attempts}
                          {job.next_run_at ? ` · 下次 ${fmt(job.next_run_at)}` : ''}
                          {job.last_error ? ` · ${job.last_error}` : ''}
                        </div>
                      ))}
                      {detail.diagnostics.dead_letter.events.map((event) => (
                        <div key={event.id} className="text-[11px] text-muted-foreground">
                          死信事件 {event.event_key} · 尝试 {event.attempts}/{event.max_attempts}
                          {event.last_error ? ` · ${event.last_error}` : ''}
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="border-t px-3 py-2">
                    <div className="text-xs text-muted-foreground mb-1">
                      审计时间线（{detail.diagnostics.timeline.length} 条）
                    </div>
                    <ol className="max-h-56 overflow-auto space-y-1">
                      {detail.diagnostics.timeline.map((row) => (
                        <li key={`${row.seq}-${row.action}`} className="text-[11px] flex gap-2">
                          <span className="font-mono text-muted-foreground shrink-0">
                            #{row.seq}
                          </span>
                          <span className="text-muted-foreground shrink-0">{fmt(row.at)}</span>
                          <span className="font-medium shrink-0">{row.action}</span>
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
                          {row.summary && (
                            <span className="text-muted-foreground truncate">{row.summary}</span>
                          )}
                        </li>
                      ))}
                      {detail.diagnostics.timeline.length === 0 && (
                        <li className="text-[11px] text-muted-foreground">暂无审计事件</li>
                      )}
                    </ol>
                  </div>
                </div>

                <div>
                  <div className="text-xs text-muted-foreground mb-1">输入</div>
                  <pre className="rounded bg-muted p-2 text-xs overflow-auto max-h-40">
                    {JSON.stringify(detail.instance.payload, null, 2)}
                  </pre>
                </div>

                {detail.shape_b.sessions.length > 0 && (
                  <div>
                    <div className="text-xs text-muted-foreground mb-1">
                      形态 B 会话 / 轮次（{detail.shape_b.turns.length} 次决策）
                    </div>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>会话</TableHead>
                          <TableHead>状态</TableHead>
                          <TableHead>停止原因</TableHead>
                          <TableHead>步数</TableHead>
                          <TableHead>工具调用</TableHead>
                          <TableHead>成本</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.shape_b.sessions.map((session) => (
                          <TableRow key={session.id}>
                            <TableCell className="font-mono text-xs">
                              {session.id.slice(0, 12)}…
                            </TableCell>
                            <TableCell>{session.status}</TableCell>
                            <TableCell>{session.stop_reason ?? '-'}</TableCell>
                            <TableCell>{session.steps}</TableCell>
                            <TableCell>{session.tool_calls}</TableCell>
                            <TableCell>{session.cost_units}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}

                {detail.planner.plans.length > 0 && (
                  <div className="space-y-3">
                    <div className="text-xs text-muted-foreground">
                      任务计划（{detail.planner.plans.length} 次运行 / {detail.planner.steps.length} 条步骤事实）
                    </div>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>计划</TableHead>
                          <TableHead>目标</TableHead>
                          <TableHead>状态</TableHead>
                          <TableHead>停止原因</TableHead>
                          <TableHead>尝试 / 重规划</TableHead>
                          <TableHead>轮次 / 工具</TableHead>
                          <TableHead>成本</TableHead>
                          <TableHead>审批</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.planner.plans.map((plan) => (
                          <TableRow key={plan.id}>
                            <TableCell className="font-mono text-xs">{plan.id.slice(0, 12)}…</TableCell>
                            <TableCell className="max-w-52 truncate text-xs" title={plan.goal}>
                              {plan.goal}
                            </TableCell>
                            <TableCell className="text-xs">
                              <Badge variant={plan.status === 'completed' ? 'secondary' : 'outline'}>
                                {plan.status}
                              </Badge>
                            </TableCell>
                            <TableCell className="text-xs">{plan.stop_reason ?? '-'}</TableCell>
                            <TableCell className="text-xs">
                              {plan.attempts} / {plan.replans}
                            </TableCell>
                            <TableCell className="text-xs">
                              {plan.steps} / {plan.tool_calls}
                            </TableCell>
                            <TableCell className="text-xs">{plan.cost_units}</TableCell>
                            <TableCell className="font-mono text-[11px]">
                              {plan.approval_id ? `${plan.approval_id.slice(0, 10)}…` : '-'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>

                    <div className="max-h-72 overflow-auto rounded border">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>计划 / 尝试</TableHead>
                            <TableHead>步骤</TableHead>
                            <TableHead>状态</TableHead>
                            <TableHead>停止原因</TableHead>
                            <TableHead>B 会话</TableHead>
                            <TableHead>轮次 / 工具</TableHead>
                            <TableHead>补偿</TableHead>
                            <TableHead>错误</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {detail.planner.steps.map((step) => (
                            <TableRow key={step.id}>
                              <TableCell className="font-mono text-[11px]">
                                {step.plan_id.slice(0, 8)}… / {step.attempt}
                              </TableCell>
                              <TableCell className="text-xs">
                                <div className="font-mono">{step.step_id}</div>
                                <div className="text-muted-foreground">{step.title ?? '-'}</div>
                              </TableCell>
                              <TableCell className="text-xs">{step.status}</TableCell>
                              <TableCell className="text-xs">{step.stop_reason ?? '-'}</TableCell>
                              <TableCell className="font-mono text-[11px]">
                                {step.session_id ? `${step.session_id.slice(0, 10)}…` : '-'}
                              </TableCell>
                              <TableCell className="text-xs">
                                {step.steps} / {step.tool_calls}
                              </TableCell>
                              <TableCell className="text-xs">
                                {step.compensation_id
                                  ? `${step.compensation_status ?? '-'} · ${step.compensation_id.slice(0, 8)}…`
                                  : '-'}
                              </TableCell>
                              <TableCell className="max-w-52 truncate text-xs" title={step.error ?? ''}>
                                {step.error ?? '-'}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div>
                    <div className="text-xs text-muted-foreground mb-1">
                      审计（{detail.audit.length} 条）
                    </div>
                    <div className="max-h-64 overflow-auto rounded border">
                      <Table>
                        <TableBody>
                          {detail.audit.slice(-20).map((row) => (
                            <TableRow key={row.id}>
                              <TableCell className="text-xs">#{row.seq}</TableCell>
                              <TableCell className="text-xs">{row.category}</TableCell>
                              <TableCell className="text-xs">{row.action}</TableCell>
                              <TableCell className="text-xs">{row.result}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-muted-foreground mb-1">
                      运行事件（{detail.events.length} 条）
                    </div>
                    <div className="max-h-64 overflow-auto rounded border">
                      <Table>
                        <TableBody>
                          {detail.events.slice(-20).map((row) => (
                            <TableRow key={row.id}>
                              <TableCell className="text-xs">#{row.seq}</TableCell>
                              <TableCell className="text-xs">{row.type}</TableCell>
                              <TableCell className="text-xs">{row.name}</TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {tab === 'approvals' && (
        <Card>
          <CardHeader className="pb-2 flex flex-row items-center justify-between gap-2">
            <CardTitle className="text-base">我的审批待办</CardTitle>
            <div className="flex items-center gap-2">
              <Input
                className="h-8 w-56"
                placeholder="按场景过滤，如 demo.approval"
                value={approvalScenarioFilter}
                onChange={(event) => setApprovalScenarioFilter(event.target.value)}
              />
              <Button size="sm" variant="outline" onClick={() => void loadApprovals()}>
                <RefreshCw className="h-3.5 w-3.5 mr-1" />
                刷新
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {approvals.length === 0 && (
                <div className="text-center text-muted-foreground py-6 text-sm">暂无待办</div>
              )}
              {approvals.map((row) => {
                const card = row.payload?.card;
                const revised =
                  revisedByApproval[row.id] ?? card?.revised ?? card?.current ?? {};
                return (
                  <Card key={row.id} className="border">
                    <CardContent className="p-3 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <Badge variant="outline">{row.scenario_key}</Badge>
                          <span className="font-mono text-xs">{row.instance_id.slice(0, 14)}…</span>
                          <span className="text-xs text-muted-foreground">节点 {row.node_id}</span>
                          {card ? (
                            <Badge>审批卡 · 三列对比</Badge>
                          ) : (
                            <Badge variant="secondary">无卡审批 · 按提示处理</Badge>
                          )}
                        </div>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            disabled={!canWrite}
                            onClick={() =>
                              void decide(row, 'approved', card ? revised : undefined)
                            }
                          >
                            通过
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canWrite}
                            onClick={() =>
                              void decide(row, 'rejected', card ? revised : undefined)
                            }
                          >
                            拒绝
                          </Button>
                        </div>
                      </div>
                      {row.prompt && <p className="text-xs text-muted-foreground">{row.prompt}</p>}
                      {row.scenario_key === 'expense.reimburse' ? (
                        <ClaimGroupView payload={row.payload} instancePayload={row.instance?.payload} />
                      ) : null}
                      {card ? (
                        <ApprovalCardView
                          card={card}
                          value={revised}
                          disabled={!canWrite}
                          onChange={(next) =>
                            setRevisedByApproval((current) => ({ ...current, [row.id]: next }))
                          }
                        />
                      ) : (
                        <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground space-y-1">
                          <div>该审批没有审批卡（人工节点），请按提示与实例数据人工判断。</div>
                          <div>审批人：{row.assignee_user_id ?? '按角色规则'}</div>
                          <details>
                            <summary className="cursor-pointer">查看实例输入</summary>
                            <pre className="mt-1 max-h-40 overflow-auto rounded bg-muted p-2 text-[11px]">
                              {JSON.stringify(row.instance.payload ?? {}, null, 2)}
                            </pre>
                          </details>
                        </div>
                      )}
                      {row.deadline_at && (
                        <div className="text-[11px] text-muted-foreground">
                          截止：{fmt(row.deadline_at)}
                        </div>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </div>
            {!canWrite && (
              <p className="text-xs text-muted-foreground mt-2">
                当前角色为只读（viewer），只能查看待办，不能提交决策。
              </p>
            )}
          </CardContent>
        </Card>
      )}

      {tab === 'dlq' && (
        <div className="space-y-4">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">死信事件</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>事件</TableHead>
                    <TableHead>场景 / 事件键</TableHead>
                    <TableHead>尝试</TableHead>
                    <TableHead>最近错误</TableHead>
                    <TableHead>创建时间</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {deadEvents.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="text-center text-muted-foreground py-6">
                        没有死信事件
                      </TableCell>
                    </TableRow>
                  )}
                  {deadEvents.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="font-mono text-xs">{row.id.slice(0, 14)}…</TableCell>
                      <TableCell className="text-xs">
                        {row.scenario_key} / {row.event_key}
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.attempts}/{row.max_attempts}
                      </TableCell>
                      <TableCell className="text-xs max-w-[320px] truncate">
                        {row.last_error ?? '-'}
                      </TableCell>
                      <TableCell className="text-xs">{fmt(row.created_at)}</TableCell>
                      <TableCell>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            disabled={!canWrite}
                            onClick={() => void replayEvent(row)}
                          >
                            <RotateCcw className="h-3.5 w-3.5 mr-1" />
                            重投
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canWrite}
                            onClick={() => void discardEvent(row)}
                          >
                            <Trash2 className="h-3.5 w-3.5 mr-1" />
                            丢弃
                          </Button>
                          {(row.instance_id ?? row.consumed_by_instance_id) && (
                            <>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setTab('instances');
                                  void openDetail(
                                    (row.instance_id ?? row.consumed_by_instance_id) as string,
                                  );
                                }}
                              >
                                查看实例
                              </Button>
                              <Button size="sm" variant="outline" asChild>
                                <Link
                                  href={`/kernel/incidents/${
                                    (row.instance_id ?? row.consumed_by_instance_id) as string
                                  }`}
                                >
                                  异常详情
                                </Link>
                              </Button>
                            </>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">失败 / 死信任务</CardTitle>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>任务</TableHead>
                    <TableHead>类型</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>尝试</TableHead>
                    <TableHead>错误</TableHead>
                    <TableHead>实例</TableHead>
                    <TableHead>更新时间</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {failedJobs.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={8} className="text-center text-muted-foreground py-6">
                        没有失败任务
                      </TableCell>
                    </TableRow>
                  )}
                  {failedJobs.map((row) => (
                    <TableRow key={row.id}>
                      <TableCell className="font-mono text-xs">{row.id.slice(0, 14)}…</TableCell>
                      <TableCell className="text-xs">{row.kind}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{row.status}</Badge>
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.attempts}/{row.max_attempts}
                      </TableCell>
                      <TableCell className="text-xs max-w-[320px] truncate">
                        {row.last_error ?? '-'}
                      </TableCell>
                      <TableCell className="text-xs">
                        {row.instance_id ? `${row.instance_id.slice(0, 12)}…` : '-'}
                      </TableCell>
                      <TableCell className="text-xs">{fmt(row.updated_at)}</TableCell>
                      <TableCell>
                        {row.instance_id ? (
                          <div className="flex gap-1">
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => {
                                setTab('instances');
                                void openDetail(row.instance_id as string);
                              }}
                            >
                              查看实例
                            </Button>
                            <Button size="sm" variant="outline" asChild>
                              <Link href={`/kernel/incidents/${row.instance_id}`}>异常详情</Link>
                            </Button>
                          </div>
                        ) : (
                          '-'
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
