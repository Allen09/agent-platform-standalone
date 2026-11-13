// 工作流远程数据访问层：只负责 fetch + 响应解析，返回结构化数据。
// 不读写 zustand store，状态编排由 workflow-store.ts 负责。
import type { NodeData, WorkflowVersion, VersionDiff, ExecutionRecord } from '@/lib/types';
import type { SerializedGraph } from './workflow-utils';

export interface WorkflowListItem {
  id: string;
  name: string;
  description: string;
  owner_id?: string | null;
  owner_name?: string | null;
  updated_at: string;
}

export interface RunNodeRun {
  node_id: string;
  node_type: string;
  status: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  duration_ms?: number;
}

export interface RunDetail {
  status: string;
  run_id?: string;
  trigger_input?: Record<string, unknown>;
  final_output?: unknown;
  duration_ms?: number;
  error_message?: string;
  node_runs?: RunNodeRun[];
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (data.code !== 0) return null;
    return data.data as T;
  } catch {
    return null;
  }
}

async function sendJson<T>(url: string, method: string, body: unknown): Promise<T | null> {
  try {
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (data.code !== 0) return null;
    return data.data as T;
  } catch {
    return null;
  }
}

// ========== 工作流主表 ==========

export async function saveWorkflowRemote(
  workflowId: string,
  workflowName: string,
  graphJson: SerializedGraph,
): Promise<boolean> {
  const res = await fetch(`/api/v1/workflows/${workflowId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: workflowName, graph_json: graphJson }),
  });
  const data = await res.json();
  if (data.code !== 0) throw new Error(data.msg || '保存失败');
  return true;
}

export async function fetchWorkflow(
  workflowId: string,
): Promise<{ name: string; graph_json: SerializedGraph } | null> {
  return getJson<{ name: string; graph_json: SerializedGraph }>(`/api/v1/workflows/${workflowId}`);
}

// ========== 版本管理 ==========

export async function fetchWorkflowVersions(workflowId: string): Promise<WorkflowVersion[] | null> {
  return getJson<WorkflowVersion[]>(`/api/v1/workflows/${workflowId}/versions?include_draft=true`);
}

export async function saveWorkflowVersion(
  workflowId: string,
  summary: string,
  graphJson: SerializedGraph,
): Promise<boolean> {
  // 先存到工作流主表
  await fetch(`/api/v1/workflows/${workflowId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ graph_json: graphJson }),
  });
  // 再存正式版本
  return sendJson<unknown>(`/api/v1/workflows/${workflowId}/versions`, 'POST', {
    change_summary: summary,
    graph_json: graphJson,
  }).then((r) => r !== null);
}

export async function rollbackWorkflowVersion(
  workflowId: string,
  versionId: string,
  summary: string,
  graphJson: SerializedGraph,
): Promise<WorkflowVersion | null> {
  // 先保存当前为草稿防止数据丢失
  await fetch(`/api/v1/workflows/${workflowId}/draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ graph_json: graphJson }),
  });
  // 执行回滚
  return sendJson<WorkflowVersion>(
    `/api/v1/workflows/${workflowId}/versions/${versionId}/rollback`,
    'POST',
    { change_summary: summary || '回滚到历史版本' },
  );
}

export async function compareWorkflowVersions(
  workflowId: string,
  fromId: string,
  toId: string,
): Promise<VersionDiff | null> {
  return getJson<VersionDiff>(`/api/v1/workflows/${workflowId}/diff?from=${fromId}&to=${toId}`);
}

export async function fetchWorkflowVersion(
  workflowId: string,
  versionId: string,
): Promise<WorkflowVersion | null> {
  return getJson<WorkflowVersion>(`/api/v1/workflows/${workflowId}/versions/${versionId}`);
}

export async function saveDraft(
  workflowId: string,
  graphJson: SerializedGraph,
): Promise<WorkflowVersion | null> {
  return sendJson<WorkflowVersion>(`/api/v1/workflows/${workflowId}/draft`, 'PUT', {
    graph_json: graphJson,
  });
}

// ========== 运行/执行历史 ==========

export async function fetchWorkflowRuns(workflowId: string): Promise<ExecutionRecord[] | null> {
  const data = await getJson<Array<Record<string, unknown>>>(`/api/v1/workflows/${workflowId}/runs`);
  if (!data) return null;
  return data.map((r) => ({
    execution_id: r.id as string,
    workflow_id: r.workflow_id as string,
    workflow_version: '1.0',
    status: r.status as 'success' | 'failed' | 'running',
    trigger_type: 'manual',
    started_at: r.started_at as string,
    finished_at: r.finished_at as string,
    duration_ms: (r.duration_ms as number) || 0,
    node_executions: [],
    outputs: r.final_output as Record<string, unknown>,
  }));
}

export async function fetchRunDetail(runId: string): Promise<RunDetail | null> {
  const r = await getJson<Record<string, unknown>>(`/api/v1/workflows/runs/${runId}`);
  if (!r) return null;
  return {
    status: String(r.status || ''),
    run_id: String(r.id || runId),
    trigger_input: r.trigger_input as Record<string, unknown> | undefined,
    final_output: r.final_output,
    duration_ms: (r.duration_ms as number) ?? undefined,
    error_message: (r.error_message as string) ?? undefined,
    node_runs: Array.isArray(r.node_runs)
      ? (r.node_runs as Array<Record<string, unknown>>).map((n) => ({
          node_id: String(n.node_id || ''),
          node_type: String(n.node_type || ''),
          status: String(n.status || ''),
          input: n.input,
          output: n.output,
          error: n.error as string | undefined,
          duration_ms: (n.duration_ms as number) ?? undefined,
        }))
      : [],
  };
}

// ========== 工作流列表 ==========

export async function fetchWorkflowList(): Promise<WorkflowListItem[] | null> {
  const data = await getJson<Array<Record<string, unknown>>>('/api/v1/workflows');
  if (!data) return null;
  return data.map((r) => ({
    id: String(r.id),
    name: String(r.name || '未命名'),
    description: String(r.description || ''),
    owner_id: (r.owner_id as string | null) ?? null,
    owner_name: (r.owner_name as string | null) ?? null,
    updated_at: String(r.updated_at || ''),
  }));
}

export async function createWorkflow(name: string, description = ''): Promise<string | null> {
  const data = await sendJson<{ id: string }>('/api/v1/workflows', 'POST', {
    name: name || '未命名工作流',
    description,
    graph_json: { nodes: [], edges: [] },
  });
  return data ? String(data.id) : null;
}

export async function renameWorkflow(
  workflowId: string,
  name: string,
  description?: string,
): Promise<boolean> {
  const body: Record<string, unknown> = { name };
  if (description !== undefined) body.description = description;
  return sendJson<unknown>(`/api/v1/workflows/${workflowId}`, 'PUT', body).then((r) => r !== null);
}

export async function deleteWorkflow(id: string): Promise<boolean> {
  return sendJson<unknown>(`/api/v1/workflows/${id}`, 'DELETE', {}).then((r) => r !== null);
}

// ========== 定时调度 ==========

export interface WorkflowSchedule {
  id: string;
  workflow_id: string;
  name: string | null;
  cron_expr: string;
  timezone: string;
  input: Record<string, unknown>;
  enabled: boolean;
  overlap_policy: string;
  last_run_at: string | null;
  last_run_id: string | null;
  last_status: string | null;
  last_error: string | null;
  next_run_at: string | null;
  next_runs?: string[];
}

export interface ScheduleInput {
  name?: string | null;
  cron_expr: string;
  timezone?: string;
  input?: Record<string, unknown>;
  enabled?: boolean;
  overlap_policy?: 'skip' | 'allow';
}

export async function fetchWorkflowSchedules(
  workflowId: string,
): Promise<WorkflowSchedule[] | null> {
  return getJson<WorkflowSchedule[]>(`/api/v1/workflows/${workflowId}/schedules`);
}

export async function createWorkflowSchedule(
  workflowId: string,
  payload: ScheduleInput,
): Promise<WorkflowSchedule | null> {
  return sendJson<WorkflowSchedule>(`/api/v1/workflows/${workflowId}/schedules`, 'POST', payload);
}

export async function updateWorkflowSchedule(
  workflowId: string,
  scheduleId: string,
  patch: Partial<ScheduleInput>,
): Promise<WorkflowSchedule | null> {
  return sendJson<WorkflowSchedule>(
    `/api/v1/workflows/${workflowId}/schedules/${scheduleId}`,
    'PATCH',
    patch,
  );
}

export async function deleteWorkflowSchedule(
  workflowId: string,
  scheduleId: string,
): Promise<boolean> {
  return sendJson<unknown>(
    `/api/v1/workflows/${workflowId}/schedules/${scheduleId}`,
    'DELETE',
    {},
  ).then((r) => r !== null);
}

export async function triggerWorkflowScheduleNow(
  workflowId: string,
  scheduleId: string,
): Promise<{ run_id: string; status: string; error_message?: string } | null> {
  return sendJson<{ run_id: string; status: string; error_message?: string }>(
    `/api/v1/workflows/${workflowId}/schedules/${scheduleId}/trigger`,
    'POST',
    {},
  );
}

export async function previewSchedule(
  workflowId: string,
  cronExpr: string,
  timezone: string,
): Promise<{ ok: boolean; error: string | null; next_runs: string[] } | null> {
  return sendJson<{ ok: boolean; error: string | null; next_runs: string[] }>(
    `/api/v1/workflows/${workflowId}/schedules/preview`,
    'POST',
    { cron_expr: cronExpr, timezone },
  );
}

// NodeData 类型仅用于类型导出一致性
export type { NodeData };
