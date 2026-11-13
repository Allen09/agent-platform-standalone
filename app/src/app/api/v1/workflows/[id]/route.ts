import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { requireResourceWrite } from '@/lib/access';
import { AUDIT, recordAudit } from '@/lib/audit';
import { findWorkflowReferences, validateGraph, loadPublishedMechanismModelIds, loadPublishedHybridModelIds, loadDataSourceStates } from '../engine';
import type { GraphData } from '../engine';
import { validateCodeNodesInGraph } from '@/lib/code-exec';
import { exportCanvasManifest, type CanvasExportIssue } from '../canvas-manifest';

export const runtime = 'nodejs';

// GET /api/v1/workflows/:id - 获取工作流
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb(
      `SELECT w.*, u.display_name AS owner_name
         FROM workflows w
         LEFT JOIN public.users u ON u.id = w.owner_id
        WHERE w.id = $1`,
      [id],
    );
    if (result.rows.length === 0) {
      return apiError('工作流不存在', 404, 404);
    }
    const wf = result.rows[0] as Record<string, unknown>;
    // graph_json 必须是图本体 {nodes,edges}；若历史数据被异常封了一层响应信封，做防御性解包
    let graphJson: unknown = wf.graph_json;
    const g = graphJson as { code?: number; data?: { graph_json?: unknown } } | null;
    if (
      g &&
      typeof g === 'object' &&
      typeof g.code === 'number' &&
      g.data &&
      g.data.graph_json !== undefined
    ) {
      graphJson = g.data.graph_json;
    }
    return apiSuccess({
      id: wf.id,
      name: wf.name,
      description: wf.description || '',
      graph_json: graphJson,
      owner_id: wf.owner_id ?? null,
      owner_name: wf.owner_name ?? null,
      current_version: wf.current_version ? Number(wf.current_version) : 0,
      // 保存时导出的内核 manifest（画布只当编辑器；执行与准入都读这里）
      manifest: wf.manifest_json ?? null,
      manifest_checksum: wf.manifest_checksum ?? null,
      manifest_error: wf.manifest_error ?? null,
      manifest_updated_at: wf.manifest_updated_at
        ? new Date(wf.manifest_updated_at as string).toISOString()
        : null,
      created_at: wf.created_at ? new Date(wf.created_at as string).toISOString() : '',
      updated_at: wf.updated_at ? new Date(wf.updated_at as string).toISOString() : '',
    });
  } catch (err) {
    console.error('[workflows/:id GET] error:', err);
    return apiError('获取工作流失败', 1, 500);
  }
}

// PUT /api/v1/workflows/:id - 保存工作流
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const actor = await getCurrentUser(request);
    if (!actor) return apiError('未登录', 401, 401);
    // 已存在：仅创建者或管理员可写；不存在：允许 member+ 创建（写入 owner_id）
    const exists = await queryDb('SELECT 1 FROM workflows WHERE id = $1', [id]);
    if (exists.rows.length > 0) {
      const denied = await requireResourceWrite(actor, 'workflows', id);
      if (denied) return denied;
    }
    const body = await request.json();

    // 更新前结构校验（非法图不覆盖原有合法图）
    if (
      body.graph_json !== undefined &&
      Array.isArray(body.graph_json?.nodes) &&
      body.graph_json.nodes.length > 0
    ) {
      const { rows: allWf } = await queryDb('SELECT id FROM workflows');
      const knownIds = new Set<string>(
        (allWf as { id: string }[]).map((r) => String(r.id)).filter((x) => x !== id),
      );
      const { rows: allAgents } = await queryDb('SELECT id FROM public.agents');
      const knownAgentIds = new Set<string>((allAgents as { id: string }[]).map((r) => String(r.id)));
      const knownMechanismModelIds = await loadPublishedMechanismModelIds();
      const knownHybridModelIds = await loadPublishedHybridModelIds();
      const knownDataSourceEnabled = await loadDataSourceStates();
      const structErrors = validateGraph(body.graph_json, {
        currentWorkflowId: id,
        knownWorkflowIds: knownIds,
        knownAgentIds,
        knownMechanismModelIds,
        knownHybridModelIds,
        knownDataSourceEnabled: knownDataSourceEnabled ?? undefined,
      });
      if (structErrors.length > 0) {
        return apiError(`工作流结构校验失败：${structErrors.join('；')}`, 1, 400);
      }
      // code 节点保存期校验：非空、大小上限、静态检查命中即拒绝
      const codeErrors = await validateCodeNodesInGraph(body.graph_json);
      if (codeErrors.length > 0) {
        return apiError(`代码节点校验失败：${codeErrors.join('；')}`, 1, 400);
      }
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    // 保存时导出 manifest（步骤/形态/flows/策略/工具可映射部分），并做内核准入校验。
    // 校验不过不阻断保存，但会把具体原因落库并返回，运行入口据此拒绝执行。
    let manifestExport:
      | { status: 'valid' | 'invalid'; checksum: string; issues: CanvasExportIssue[]; manifest: unknown }
      | null = null;
    if (body.graph_json !== undefined || body.name !== undefined) {
      const existing = await queryDb<{ name: string; graph_json: unknown }>(
        `SELECT name, graph_json FROM workflows WHERE id = $1 LIMIT 1`,
        [id],
      );
      const graphForExport = (body.graph_json ?? existing.rows[0]?.graph_json) as {
        nodes?: unknown[];
        edges?: unknown[];
      } | null;
      if (graphForExport && Array.isArray(graphForExport.nodes) && graphForExport.nodes.length > 0) {
        const exp = await exportCanvasManifest({
          workflowId: id,
          name: String(body.name ?? existing.rows[0]?.name ?? id),
          graph: graphForExport as unknown as GraphData,
        });
        manifestExport = {
          status: exp.issues.length === 0 ? 'valid' : 'invalid',
          checksum: exp.checksum,
          issues: exp.issues,
          manifest: exp.manifest,
        };
        fields.push(`manifest_json = $${idx}::jsonb`);
        values.push(JSON.stringify(exp.manifest));
        idx++;
        fields.push(`manifest_checksum = $${idx}`);
        values.push(exp.checksum);
        idx++;
        fields.push(`manifest_error = $${idx}`);
        values.push(exp.issues.length > 0 ? JSON.stringify(exp.issues) : null);
        idx++;
        fields.push(`manifest_updated_at = NOW()`);
      }
    }

    if (body.name !== undefined) {
      fields.push(`name = $${idx}`);
      values.push(body.name);
      idx++;
    }
    if (body.description !== undefined) {
      fields.push(`description = $${idx}`);
      values.push(body.description);
      idx++;
    }
    if (body.graph_json !== undefined) {
      fields.push(`graph_json = $${idx}::jsonb`);
      values.push(JSON.stringify(body.graph_json));
      idx++;
    }

    if (fields.length === 0) {
      return apiError('没有可更新的字段', 1, 400);
    }

    fields.push(`updated_at = NOW()`);
    values.push(id);

    const result = await queryDb(
      `UPDATE workflows SET ${fields.join(', ')} WHERE id = $${idx} RETURNING *`,
      values,
    );

    if (result.rows.length === 0) {
      // 不存在则插入
      await queryDb(
        `INSERT INTO workflows (id, name, description, graph_json, owner_id)
         VALUES ($1, $2, $3, $4::jsonb, $5)`,
        [id, body.name || '未命名工作流', body.description || '', JSON.stringify(body.graph_json || {}), actor.id],
      );
      if (manifestExport) {
        await queryDb(
          `UPDATE workflows
              SET manifest_json = $2::jsonb, manifest_checksum = $3, manifest_error = $4, manifest_updated_at = NOW()
            WHERE id = $1`,
          [
            id,
            JSON.stringify(manifestExport.manifest),
            manifestExport.checksum,
            manifestExport.issues.length > 0 ? JSON.stringify(manifestExport.issues) : null,
          ],
        );
      }
    }

    {
      const isPublish = body.status === 'published';
      await recordAudit({
        action: isPublish ? AUDIT.WORKFLOW_PUBLISH : AUDIT.WORKFLOW_UPDATE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow',
        resourceId: id,
        result: 'success',
        detail: {
          updated_fields: Object.keys(body),
          upserted: result.rows.length === 0,
          manifest_status: manifestExport?.status ?? 'skipped',
          manifest_checksum: manifestExport?.checksum ?? null,
        },
      });
    }

    return apiSuccess({ manifest_export: manifestExport }, '保存成功');
  } catch (err) {
    console.error('[workflows/:id PUT] error:', err);
    return apiError('保存工作流失败', 1, 500);
  }
}

// PATCH /api/v1/workflows/:id - 更新工作流（别名 PUT）
export async function PATCH(
  request: Request,
  params: { params: Promise<{ id: string }> },
) {
  return PUT(request, params);
}

// DELETE /api/v1/workflows/:id - 删除工作流
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const actor = await getCurrentUser(request);
    if (!actor) return apiError('未登录', 401, 401);
    const denied = await requireResourceWrite(actor, 'workflows', id);
    if (denied) return denied;

    // RESTRICT：若该工作流正被其它工作流的子图节点引用，拒绝删除
    const referrers = await findWorkflowReferences(id);
    if (referrers.length > 0) {
      return apiError(
        `该工作流正被子工作流节点引用，无法删除。请先删除引用方工作流：${referrers.join(', ')}`,
        1,
        409,
      );
    }

    await queryDb('DELETE FROM workflows WHERE id = $1', [id]);

    {
      await recordAudit({
        action: AUDIT.WORKFLOW_DELETE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow',
        resourceId: id,
        result: 'success',
      });
    }

    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[workflows/:id DELETE] error:', err);
    return apiError('删除工作流失败', 1, 500);
  }
}
