import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { findWorkflowReferences, validateGraph } from '../engine';

export const runtime = 'nodejs';

// GET /api/v1/workflows/:id - 获取工作流
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM workflows WHERE id = $1', [id]);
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
      current_version: wf.current_version ? Number(wf.current_version) : 0,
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
      const structErrors = validateGraph(body.graph_json, {
        currentWorkflowId: id,
        knownWorkflowIds: knownIds,
        knownAgentIds,
      });
      if (structErrors.length > 0) {
        return apiError(`工作流结构校验失败：${structErrors.join('；')}`, 1, 400);
      }
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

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
        `INSERT INTO workflows (id, name, description, graph_json)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [id, body.name || '未命名工作流', body.description || '', JSON.stringify(body.graph_json || {})],
      );
    }

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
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
        },
      });
    }

    return apiSuccess(null, '保存成功');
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

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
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
