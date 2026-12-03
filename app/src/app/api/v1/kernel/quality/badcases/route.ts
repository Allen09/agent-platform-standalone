import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import { createBadcase, listBadcases, toErrorResponse, updateBadcase } from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/badcases */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const url = new URL(request.url);
  try {
    const items = await listBadcases({
      tenantId: tenantOf(actor),
      status: url.searchParams.get('status'),
      severity: url.searchParams.get('severity'),
      limit: Number(url.searchParams.get('limit') ?? 100),
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/quality/badcases — 由反馈/评测失败升级为 badcase */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  try {
    const item = await createBadcase({
      tenantId: tenantOf(actor),
      source: typeof body.source === 'string' ? body.source : 'manual',
      sourceRef: typeof body.source_ref === 'string' ? body.source_ref : null,
      targetType: typeof body.target_type === 'string' ? body.target_type : 'agent',
      targetKey: typeof body.target_key === 'string' ? body.target_key : '',
      targetVersion: typeof body.target_version === 'string' ? body.target_version : null,
      severity: body.severity,
      rootCause: body.root_cause,
      summary: typeof body.summary === 'string' ? body.summary : null,
      owner: typeof body.owner === 'string' ? body.owner : null,
      linkedEvalCaseId: typeof body.linked_eval_case_id === 'string' ? body.linked_eval_case_id : null,
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
      createdBy: actor.id,
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** PATCH /api/v1/kernel/quality/badcases — 根因/状态/负责人 */
export async function PATCH(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const id = typeof body.id === 'string' ? body.id : '';
  if (!id) return apiError('id 必填');
  try {
    const item = await updateBadcase({
      tenantId: tenantOf(actor),
      id,
      status: body.status,
      rootCause: body.root_cause,
      owner: typeof body.owner === 'string' ? body.owner : undefined,
      severity: body.severity,
      summary: typeof body.summary === 'string' ? body.summary : undefined,
      actorId: actor.id,
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
