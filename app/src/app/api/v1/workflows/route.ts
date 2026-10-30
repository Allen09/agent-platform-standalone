import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { validateGraph } from './engine';

function genId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export const runtime = 'nodejs';

// GET /api/v1/workflows - 工作流列表
export async function GET() {
  try {
    const { rows } = await queryDb(
      'SELECT id, name, description, created_at, updated_at FROM workflows ORDER BY updated_at DESC LIMIT 50'
    );
    const list = (rows as Record<string, unknown>[]).map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
    return apiSuccess(list);
  } catch (e) {
    return apiError(e instanceof Error ? e.message : '查询失败');
  }
}

// POST /api/v1/workflows - 新建工作流
export async function POST(request: Request) {
  try {
    const body = await request.json();
    const id = body.id || genId('wf');
    const name = body.name || '未命名工作流';
    const description = body.description || '';
    const graphJson = body.graph_json || { nodes: [], edges: [] };

    // 保存前结构校验（非空图才校验，空画布允许创建）
    if (graphJson && Array.isArray(graphJson.nodes) && graphJson.nodes.length > 0) {
      const { rows: allWf } = await queryDb('SELECT id FROM workflows');
      const knownIds = new Set<string>(
        (allWf as { id: string }[]).map((r) => String(r.id)).filter((x) => x !== id),
      );
      const { rows: allAgents } = await queryDb('SELECT id FROM public.agents');
      const knownAgentIds = new Set<string>((allAgents as { id: string }[]).map((r) => String(r.id)));
      const structErrors = validateGraph(graphJson, {
        currentWorkflowId: id,
        knownWorkflowIds: knownIds,
        knownAgentIds,
      });
      if (structErrors.length > 0) {
        return apiError(`工作流结构校验失败：${structErrors.join('；')}`, 1, 400);
      }
    }

    const { rows } = await queryDb(
      'INSERT INTO workflows (id, name, description, graph_json) VALUES ($1, $2, $3, $4) RETURNING id, name, description, graph_json, created_at, updated_at',
      [id, name, description, graphJson]
    );
    const list = rows as Record<string, unknown>[];
    const r = list[0];

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action: AUDIT.WORKFLOW_CREATE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'workflow',
        resourceId: String(r.id),
        result: 'success',
        detail: { name: r.name },
      });
    }

    let outGraphJson: unknown = r.graph_json;
    const og = outGraphJson as { code?: number; data?: { graph_json?: unknown } } | null;
    if (
      og &&
      typeof og === 'object' &&
      typeof og.code === 'number' &&
      og.data &&
      og.data.graph_json !== undefined
    ) {
      outGraphJson = og.data.graph_json;
    }
    return apiSuccess({
      id: r.id,
      name: r.name,
      description: r.description || '',
      graph_json: outGraphJson,
      created_at: r.created_at,
      updated_at: r.updated_at,
    }, '创建成功');
  } catch (e) {
    return apiError(e instanceof Error ? e.message : '创建失败');
  }
}
