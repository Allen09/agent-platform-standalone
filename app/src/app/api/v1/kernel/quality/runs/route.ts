import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import {
  createEvalRun,
  executeEvalRun,
  listEvalRuns,
  loadEvalCasesByKey,
  QUALITY_TARGET_TYPES,
  toErrorResponse,
  type KernelActor,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/runs — 回归运行列表 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const url = new URL(request.url);
  try {
    const items = await listEvalRuns({
      tenantId: tenantOf(actor),
      targetType: url.searchParams.get('target_type'),
      targetKey: url.searchParams.get('target_key'),
      limit: Number(url.searchParams.get('limit') ?? 50),
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/quality/runs — 触发一次回归（wait=true 同步执行） */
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
  const targetType = String(body.target_type ?? '');
  if (!(QUALITY_TARGET_TYPES as readonly string[]).includes(targetType)) {
    return apiError(`target_type 不合法：${targetType}`);
  }
  const targetKey = typeof body.target_key === 'string' ? body.target_key.trim() : '';
  const setKey = typeof body.set_key === 'string' ? body.set_key.trim() : '';
  if (!targetKey || !setKey) return apiError('target_key / set_key 必填');

  const tenantId = tenantOf(actor);
  const wait = body.wait !== false;
  try {
    const loaded = await loadEvalCasesByKey(
      tenantId,
      setKey,
      body.set_version === undefined ? null : Number(body.set_version),
    );
    const { run, jobId } = await createEvalRun({
      tenantId,
      targetType: targetType as never,
      targetKey,
      candidateVersion: body.candidate_version === undefined ? null : String(body.candidate_version),
      baselineVersion: body.baseline_version === undefined ? null : String(body.baseline_version),
      setKey,
      setVersion: loaded.version,
      setId: loaded.set.id,
      triggerKind: typeof body.trigger_kind === 'string' ? body.trigger_kind : 'manual',
      requestedBy: actor.id,
      enqueue: !wait,
    });
    if (!wait) return apiSuccess({ run, job_id: jobId, executed: false });
    const executed = await executeEvalRun(tenantId, run.id, {
      actor: { id: actor.id, role: actor.role, teamId: null, tenantId } as KernelActor,
    });
    return apiSuccess({ run: executed, job_id: jobId, executed: true });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
