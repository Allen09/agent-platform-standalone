import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import {
  listEvalSetVersions,
  loadEvalCasesByKey,
  publishEvalSetVersion,
  requireEvalSet,
  rollbackEvalSetVersion,
  toErrorResponse,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/eval-sets/{setKey}[?version=N&include_cases=1] */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ setKey: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const { setKey } = await params;
  const url = new URL(request.url);
  const version = url.searchParams.get('version');
  try {
    const set = await requireEvalSet(tenantOf(actor), setKey);
    const versions = await listEvalSetVersions(tenantOf(actor), setKey);
    const includeCases = url.searchParams.get('include_cases') === '1';
    let cases: unknown[] = [];
    if (includeCases) {
      const loaded = await loadEvalCasesByKey(
        tenantOf(actor),
        setKey,
        version === null ? null : Number(version),
      );
      cases = loaded.cases;
    }
    return apiSuccess({ item: set, versions, cases });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/quality/eval-sets/{setKey} — 发布新版本（用例冻结） */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ setKey: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const { setKey } = await params;
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  try {
    const result = await publishEvalSetVersion({
      tenantId: tenantOf(actor),
      setKey,
      cases: body.cases,
      note: typeof body.note === 'string' ? body.note : null,
      actorId: actor.id,
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** PATCH /api/v1/kernel/quality/eval-sets/{setKey} — 回滚指针 */
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ setKey: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const { setKey } = await params;
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const version = Number(body.version);
  if (!Number.isInteger(version) || version <= 0) return apiError('version 必须是正整数');
  try {
    const item = await rollbackEvalSetVersion({
      tenantId: tenantOf(actor),
      setKey,
      version,
      actorId: actor.id,
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
