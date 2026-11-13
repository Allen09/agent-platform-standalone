import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { validateGraph, loadPublishedMechanismModelIds, loadPublishedHybridModelIds, loadDataSourceStates } from './engine';
import type { GraphData } from './engine';
import { validateCodeNodesInGraph } from '@/lib/code-exec';
import { exportCanvasManifest, type CanvasExportIssue } from './canvas-manifest';

function genId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export const runtime = 'nodejs';

// GET /api/v1/workflows - 工作流列表
export async function GET() {
  try {
    const { rows } = await queryDb(
      `SELECT w.id, w.name, w.description, w.owner_id, u.display_name AS owner_name,
              w.created_at, w.updated_at
         FROM workflows w
         LEFT JOIN public.users u ON u.id = w.owner_id
        ORDER BY w.updated_at DESC LIMIT 50`
    );
    const list = (rows as Record<string, unknown>[]).map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      owner_id: r.owner_id ?? null,
      owner_name: r.owner_name ?? null,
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
    // 创建者：写入 owner_id，供后续资源级权限校验（member 仅能改自己创建的工作流）
    const actor = await getCurrentUser(request).catch(() => null);

    // 保存前结构校验（非空图才校验，空画布允许创建）
    if (graphJson && Array.isArray(graphJson.nodes) && graphJson.nodes.length > 0) {
      const { rows: allWf } = await queryDb('SELECT id FROM workflows');
      const knownIds = new Set<string>(
        (allWf as { id: string }[]).map((r) => String(r.id)).filter((x) => x !== id),
      );
      const { rows: allAgents } = await queryDb('SELECT id FROM public.agents');
      const knownAgentIds = new Set<string>((allAgents as { id: string }[]).map((r) => String(r.id)));
      // 已发布且启用的机理模型（查询失败时降级为空集合，跳过存在性校验）
      const knownMechanismModelIds = await loadPublishedMechanismModelIds();
      const knownHybridModelIds = await loadPublishedHybridModelIds();
      const knownDataSourceEnabled = await loadDataSourceStates();
      const structErrors = validateGraph(graphJson, {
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
      const codeErrors = await validateCodeNodesInGraph(graphJson);
      if (codeErrors.length > 0) {
        return apiError(`代码节点校验失败：${codeErrors.join('；')}`, 1, 400);
      }
    }

    // 保存时导出内核 manifest（校验不过不阻断创建，但具体原因会返回并落库）
    let manifestExport:
      | { status: 'valid' | 'invalid'; checksum: string; issues: CanvasExportIssue[]; manifest: unknown }
      | null = null;
    if (graphJson && Array.isArray(graphJson.nodes) && graphJson.nodes.length > 0) {
      const exp = await exportCanvasManifest({
        workflowId: id,
        name,
        graph: graphJson as GraphData,
      });
      manifestExport = {
        status: exp.issues.length === 0 ? 'valid' : 'invalid',
        checksum: exp.checksum,
        issues: exp.issues,
        manifest: exp.manifest,
      };
    }

    const { rows } = await queryDb(
      `INSERT INTO workflows
         (id, name, description, graph_json, owner_id,
          manifest_json, manifest_checksum, manifest_error, manifest_updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, CASE WHEN $6::jsonb IS NULL THEN NULL ELSE NOW() END)
       RETURNING id, name, description, graph_json, owner_id, created_at, updated_at`,
      [
        id,
        name,
        description,
        graphJson,
        actor?.id ?? null,
        manifestExport ? JSON.stringify(manifestExport.manifest) : null,
        manifestExport?.checksum ?? null,
        manifestExport && manifestExport.issues.length > 0 ? JSON.stringify(manifestExport.issues) : null,
      ]
    );
    const list = rows as Record<string, unknown>[];
    const r = list[0];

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
      manifest_export: manifestExport,
    }, '创建成功');
  } catch (e) {
    return apiError(e instanceof Error ? e.message : '创建失败');
  }
}
