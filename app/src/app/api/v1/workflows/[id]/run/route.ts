import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import type { GraphData } from '../../engine';
import { runCanvasWorkflow } from '../../canvas-runner';

export const runtime = 'nodejs';

// POST /api/v1/workflows/:id/run - 触发工作流执行（内核托管，异步返回 running）
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const triggerInput = (body.input ?? body.inputs ?? {}) as Record<string, unknown>;

    const actor = await getCurrentUser(request).catch(() => null);
    if (!actor) return apiError('未登录', 401, 401);

    const wfRes = await queryDb<{ name: string; graph_json: GraphData }>(
      'SELECT name, graph_json FROM workflows WHERE id = $1',
      [id],
    );
    if (wfRes.rows.length === 0) {
      return apiError('工作流不存在', 404, 404);
    }
    const wf = wfRes.rows[0];
    const graph = wf.graph_json;

    if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
      return apiError('工作流为空，无法执行', 1, 400);
    }

    const startedAt = new Date().toISOString();
    const result = await runCanvasWorkflow({
      workflowId: id,
      graph,
      name: wf.name,
      triggerInput,
      actor: {
        id: actor.id,
        role: actor.role,
        teamId: actor.team_id,
        tenantId: actor.tenant_id,
        email: actor.email,
      },
      detached: true,
    });

    // 导出/准入失败：给出具体原因，不静默降级到旧引擎
    if (!result.ok && result.status !== 'rejected') {
      return Response.json(
        {
          code: 1,
          msg: `画布导出未通过内核准入：${result.issues.map((i) => i.message).join('；')}`,
          data: {
            error_code: 'CANVAS_MANIFEST_INVALID',
            manifest_checksum: result.manifestChecksum,
            issues: result.issues,
          },
        },
        { status: 400 },
      );
    }

    // 启动闸门拒绝：实例已进入 gate.on_reject 并关单
    if (result.gateDecision === 'reject') {
      await recordAudit({
        action: AUDIT.WORKFLOW_RUN,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow_run',
        resourceId: result.runId ?? id,
        result: 'failure',
        detail: { workflow_id: id, instance_id: result.instanceId, gate: 'scenario_start' },
        errorMsg: result.errorMessage ?? '策略拒绝',
      });
      return Response.json(
        {
          code: 1,
          msg: result.errorMessage ?? '场景启动被策略拒绝',
          data: {
            error_code: 'POLICY_REJECTED',
            run_id: result.runId,
            instance_id: result.instanceId,
            state: result.state,
            manifest_checksum: result.manifestChecksum,
          },
        },
        { status: 403 },
      );
    }

    await recordAudit({
      action: AUDIT.WORKFLOW_RUN,
      actor: { id: actor.id, email: actor.email, role: actor.role },
      request,
      resourceType: 'workflow_run',
      resourceId: result.runId ?? id,
      result: 'success',
      detail: {
        workflow_id: id,
        instance_id: result.instanceId,
        trigger_input: triggerInput,
        manifest_checksum: result.manifestChecksum,
      },
    });

    return apiSuccess(
      {
        run_id: result.runId,
        instance_id: result.instanceId,
        status: result.status,
        trigger_input: triggerInput,
        started_at: startedAt,
        manifest_checksum: result.manifestChecksum,
        error_message: result.errorMessage,
      },
      '已开始执行',
    );
  } catch (err) {
    console.error('[workflows/:id/run POST] error:', err);
    return apiError('执行工作流失败', 1, 500);
  }
}
