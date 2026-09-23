import { queryDb } from '@/lib/db';
import { ensureSchema } from './engine';

function genId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface VersionRecord {
  id: string;
  workflow_id: string;
  version: number;
  label: string;
  change_summary: string;
  graph_json: Record<string, unknown>;
  is_draft: boolean;
  created_by: string | null;
  created_at: string;
}

function rowToVersion(row: Record<string, unknown>): VersionRecord {
  return {
    id: row.id as string,
    workflow_id: row.workflow_id as string,
    version: Number(row.version),
    label: (row.label as string) || '',
    change_summary: (row.change_summary as string) || '',
    graph_json: (row.graph_json as Record<string, unknown>) || {},
    is_draft: Boolean(row.is_draft),
    created_by: (row.created_by as string) || null,
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : '',
  };
}

/** 获取工作流详情（带 graph_json） */
export async function getWorkflow(workflowId: string): Promise<Record<string, unknown> | null> {
  await ensureSchema();
  const res = await queryDb('SELECT * FROM workflows WHERE id = $1', [workflowId]);
  const rows = res.rows as Record<string, unknown>[];
  return rows.length > 0 ? rows[0] : null;
}

/** 列出版本（正式版倒序；可选包含草稿） */
export async function listVersions(
  workflowId: string,
  includeDraft = false,
): Promise<VersionRecord[]> {
  await ensureSchema();
  let sql = 'SELECT * FROM workflow_versions WHERE workflow_id = $1';
  const params: unknown[] = [workflowId];
  if (!includeDraft) {
    sql += ' AND is_draft = false';
  }
  sql += ' ORDER BY version DESC, created_at DESC';
  const res = await queryDb(sql, params);
  return (res.rows as Record<string, unknown>[]).map(rowToVersion);
}

/** 获取单个版本详情 */
export async function getVersion(versionId: string): Promise<VersionRecord | null> {
  await ensureSchema();
  const res = await queryDb('SELECT * FROM workflow_versions WHERE id = $1', [versionId]);
  const rows = res.rows as Record<string, unknown>[];
  return rows.length > 0 ? rowToVersion(rows[0]) : null;
}

/** 手动保存正式版本（从当前 graph_json 固化） */
export async function saveVersion(
  workflowId: string,
  opts: { change_summary?: string; label?: string; created_by?: string } = {},
): Promise<VersionRecord> {
  await ensureSchema();

  const wf = await getWorkflow(workflowId);
  if (!wf) throw new Error('工作流不存在');

  // 1. 获取当前最大正式版本号
  const maxRes = await queryDb(
    `SELECT COALESCE(MAX(version), 0) AS max_ver
     FROM workflow_versions WHERE workflow_id = $1 AND is_draft = false`,
    [workflowId],
  );
  const maxVer = Number((maxRes.rows as Record<string, unknown>[])[0].max_ver) || 0;
  const nextVer = maxVer + 1;

  const id = genId('ver');
  const label = opts.label || `v${nextVer}`;

  // 2. 插入新版本
  const insRes = await queryDb(
    `INSERT INTO workflow_versions
       (id, workflow_id, version, label, change_summary, graph_json, is_draft, created_by)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, false, $7)
     RETURNING *`,
    [
      id, workflowId, nextVer, label,
      opts.change_summary || '',
      JSON.stringify(wf.graph_json || {}),
      opts.created_by || null,
    ],
  );
  const newVer = rowToVersion((insRes.rows as Record<string, unknown>[])[0]);

  // 3. 更新 workflows.current_version 和 updated_at
  await queryDb(
    `UPDATE workflows SET current_version = $2, updated_at = NOW() WHERE id = $1`,
    [workflowId, nextVer],
  );

  return newVer;
}

/** 保存/更新草稿（每个 workflow 只有一条草稿，反复覆盖） */
export async function saveDraft(
  workflowId: string,
  graphJson: Record<string, unknown>,
  opts: { created_by?: string } = {},
): Promise<VersionRecord> {
  await ensureSchema();

  const wf = await getWorkflow(workflowId);
  if (!wf) throw new Error('工作流不存在');

  // 更新当前工作流的 graph_json（草稿也同步到主表，保证打开时就是最新）
  await queryDb(
    `UPDATE workflows SET graph_json = $2::jsonb, updated_at = NOW() WHERE id = $1`,
    [workflowId, JSON.stringify(graphJson)],
  );

  // UPSERT 草稿
  const res = await queryDb(
    `INSERT INTO workflow_versions (id, workflow_id, version, label, graph_json, is_draft, created_by)
     VALUES ($1, $2, 0, 'draft', $3::jsonb, true, $4)
     ON CONFLICT (workflow_id) WHERE is_draft = true
     DO UPDATE SET
       graph_json = EXCLUDED.graph_json,
       created_by = EXCLUDED.created_by,
       id = EXCLUDED.id
     RETURNING *`,
    [
      genId('draft'),
      workflowId,
      JSON.stringify(graphJson),
      opts.created_by || null,
    ],
  );

  return rowToVersion((res.rows as Record<string, unknown>[])[0]);
}

/** 获取草稿（如果有） */
export async function getDraft(workflowId: string): Promise<VersionRecord | null> {
  await ensureSchema();
  const res = await queryDb(
    `SELECT * FROM workflow_versions WHERE workflow_id = $1 AND is_draft = true LIMIT 1`,
    [workflowId],
  );
  const rows = res.rows as Record<string, unknown>[];
  return rows.length > 0 ? rowToVersion(rows[0]) : null;
}

/** 回滚到指定版本：把该版本 graph_json 应用为当前图，并生成新的正式版本 */
export async function rollbackToVersion(
  workflowId: string,
  versionId: string,
  opts: { change_summary?: string; created_by?: string } = {},
): Promise<VersionRecord> {
  await ensureSchema();

  const targetVer = await getVersion(versionId);
  if (!targetVer) throw new Error('目标版本不存在');
  if (targetVer.workflow_id !== workflowId) throw new Error('版本不属于该工作流');

  // 1. 先把目标版本的图写回 workflows 当前图
  await queryDb(
    `UPDATE workflows SET graph_json = $2::jsonb, updated_at = NOW() WHERE id = $1`,
    [workflowId, JSON.stringify(targetVer.graph_json || {})],
  );

  // 2. 生成新的正式版本（注明回滚来源）
  const autoSummary = opts.change_summary
    ? `回滚自 ${targetVer.label || `v${targetVer.version}`}：${opts.change_summary}`
    : `回滚自 ${targetVer.label || `v${targetVer.version}`}：${targetVer.change_summary || '无摘要'}`;

  return saveVersion(workflowId, {
    change_summary: autoSummary,
    label: '', // 让 saveVersion 自动生成 vN
    created_by: opts.created_by,
  });
}

/** 对比两个版本的 graph_json 差异 */
export interface GraphDiff {
  nodes_added: Array<{ id: string; type: string; label?: string }>;
  nodes_removed: Array<{ id: string; type: string; label?: string }>;
  nodes_modified: Array<{
    id: string;
    type: string;
    label?: string;
    changed_fields: string[];
  }>;
  edges_added: Array<{ id: string; source: string; target: string }>;
  edges_removed: Array<{ id: string; source: string; target: string }>;
}

export async function diffVersions(
  fromId: string,
  toId: string,
): Promise<GraphDiff> {
  await ensureSchema();
  const [fromV, toV] = await Promise.all([getVersion(fromId), getVersion(toId)]);
  if (!fromV) throw new Error('from 版本不存在');
  if (!toV) throw new Error('to 版本不存在');

  const fromGraph = fromV.graph_json as {
    nodes?: Array<{ id: string; type?: string; data?: { label?: string } }>;
    edges?: Array<{ id: string; source?: string; target?: string }>;
  };
  const toGraph = toV.graph_json as {
    nodes?: Array<{ id: string; type?: string; data?: { label?: string } }>;
    edges?: Array<{ id: string; source?: string; target?: string }>;
  };

  const fromNodes = new Map((fromGraph.nodes || []).map((n) => [n.id, n]));
  const toNodes = new Map((toGraph.nodes || []).map((n) => [n.id, n]));

  const nodesAdded: GraphDiff['nodes_added'] = [];
  const nodesRemoved: GraphDiff['nodes_removed'] = [];
  const nodesModified: GraphDiff['nodes_modified'] = [];

  // 新增节点
  for (const n of toGraph.nodes || []) {
    if (!fromNodes.has(n.id)) {
      nodesAdded.push({ id: n.id, type: n.type || 'unknown', label: n.data?.label });
    }
  }
  // 删除节点
  for (const n of fromGraph.nodes || []) {
    if (!toNodes.has(n.id)) {
      nodesRemoved.push({ id: n.id, type: n.type || 'unknown', label: n.data?.label });
    }
  }
  // 修改节点
  for (const [id, toNode] of toNodes.entries()) {
    const fromNode = fromNodes.get(id);
    if (!fromNode) continue;
    const changedFields: string[] = [];
    if (fromNode.type !== toNode.type) changedFields.push('type');
    if (fromNode.data?.label !== toNode.data?.label) changedFields.push('label');
    // 比较 data 下一些关键字段
    const fromData = fromNode.data || {};
    const toData = toNode.data || {};
    const compareKeys = [
      'prompt', 'model_alias', 'tool_id', 'skill_id',
      'condition_type', 'condition_expression', 'condition_variable',
      'loop_type', 'loop_count', 'loop_condition',
      'approval_prompt', 'approval_mode', 'on_reject',
      'code_language', 'code_content',
      'input_vars', 'output_expr', 'param_mapping',
    ];
    for (const k of compareKeys) {
      if (JSON.stringify((fromData as Record<string, unknown>)[k]) !==
          JSON.stringify((toData as Record<string, unknown>)[k])) {
        changedFields.push(k);
      }
    }
    if (changedFields.length > 0) {
      nodesModified.push({
        id,
        type: toNode.type || 'unknown',
        label: toNode.data?.label,
        changed_fields: changedFields,
      });
    }
  }

  // 边对比
  const fromEdges = new Map((fromGraph.edges || []).map((e) => [e.id, e]));
  const toEdges = new Map((toGraph.edges || []).map((e) => [e.id, e]));
  const edgesAdded: GraphDiff['edges_added'] = [];
  const edgesRemoved: GraphDiff['edges_removed'] = [];
  for (const e of toGraph.edges || []) {
    if (!fromEdges.has(e.id)) {
      edgesAdded.push({ id: e.id, source: e.source || '', target: e.target || '' });
    }
  }
  for (const e of fromGraph.edges || []) {
    if (!toEdges.has(e.id)) {
      edgesRemoved.push({ id: e.id, source: e.source || '', target: e.target || '' });
    }
  }

  return {
    nodes_added: nodesAdded,
    nodes_removed: nodesRemoved,
    nodes_modified: nodesModified,
    edges_added: edgesAdded,
    edges_removed: edgesRemoved,
  };
}
