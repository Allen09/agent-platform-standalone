import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { previewScenarioDraft } from '@/kernel/scenario/drafts';
import { mergeProposalContract } from '@/kernel/proposal/contract';
import { listScenarioTemplates } from '@/kernel/scenario/templates';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenario-templates
 *   可用场景模板与参数说明（业务人员填参数即可生成 manifest）。
 *
 * POST /api/v1/kernel/scenario-templates
 *   body: { template, params }
 *   生成 manifest → 建本场景表 → 走现有准入校验。
 *   只预检，不登记版本；非法配置返回可读原因。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  return apiSuccess({ items: listScenarioTemplates() });
}

export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以预检场景模板', 403, 403);

  let body: { template?: unknown; params?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.template !== 'string') return apiError('template 必填');
  const params =
    body.params && typeof body.params === 'object' && !Array.isArray(body.params)
      ? (body.params as Record<string, unknown>)
      : {};
  try {
    const preview = await previewScenarioDraft({ template: body.template, params });
    const contract = mergeProposalContract(preview.manifest);
    return apiSuccess({
      template: body.template,
      checksum: preview.checksum,
      manifest: preview.manifest,
      tables_ddl: preview.tablesDdl,
      admission: preview.admission,
      output_contract: {
        source: contract.source,
        digest: contract.digest,
        extra_fields: contract.extraFields,
        merged_schema: contract.schema,
      },
    });
  } catch (err) {
    const details = (err as { details?: unknown })?.details;
    return apiError(err instanceof Error ? err.message : '模板预检失败', 1, 400, details ?? null);
  }
}
