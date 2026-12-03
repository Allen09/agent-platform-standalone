import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import {
  exportQualityData,
  listQualityExports,
  QUALITY_EXPORT_PURPOSES,
  toErrorResponse,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/exports — 导出留痕列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const url = new URL(request.url);
  try {
    const items = await listQualityExports(tenantOf(actor), {
      limit: Number(url.searchParams.get('limit') ?? 50),
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/quality/exports — 导出 badcase/反馈（JSONL v1） */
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
  const purpose = String(body.purpose ?? '');
  if (!(QUALITY_EXPORT_PURPOSES as readonly string[]).includes(purpose)) {
    return apiError(`purpose 不合法：${purpose}`);
  }
  try {
    const result = await exportQualityData({
      tenantId: tenantOf(actor),
      selector:
        body.selector && typeof body.selector === 'object'
          ? (body.selector as never)
          : { sources: ['badcase'] },
      purpose: purpose as never,
      requestedBy: actor.id,
      strict: body.strict !== false,
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
