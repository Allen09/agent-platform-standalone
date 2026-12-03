import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { hasQualityAccess, requireQualityAccess } from '@/lib/quality-access';
import {
  createFeedback,
  getFeedback,
  listFeedback,
  toErrorResponse,
  withdrawFeedback,
  type FeedbackInput,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/feedback — 反馈列表（质量角色/管理员） */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const url = new URL(request.url);
  try {
    const items = await listFeedback({
      tenantId: tenantOf(actor),
      status: url.searchParams.get('status'),
      kind: url.searchParams.get('kind'),
      targetType: url.searchParams.get('target_type'),
      targetId: url.searchParams.get('target_id'),
      limit: Number(url.searchParams.get('limit') ?? 100),
    });
    return apiSuccess({ items });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** POST /api/v1/kernel/quality/feedback — 好评/差评/纠错/引用纠错 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const feedback: FeedbackInput = {
    kind: String(body.kind ?? '') as FeedbackInput['kind'],
    rating: body.rating === 'up' || body.rating === 'down' ? body.rating : null,
    target_type: String(body.target_type ?? ''),
    target_id: String(body.target_id ?? ''),
    session_id: typeof body.session_id === 'string' ? body.session_id : null,
    message_id: typeof body.message_id === 'string' ? body.message_id : null,
    instance_id: typeof body.instance_id === 'string' ? body.instance_id : null,
    run_id: typeof body.run_id === 'string' ? body.run_id : null,
    scenario_key: typeof body.scenario_key === 'string' ? body.scenario_key : null,
    agent_id: typeof body.agent_id === 'string' ? body.agent_id : null,
    model: typeof body.model === 'string' ? body.model : null,
    prompt_version: typeof body.prompt_version === 'string' ? body.prompt_version : null,
    reason_code: typeof body.reason_code === 'string' ? body.reason_code : null,
    comment: typeof body.comment === 'string' ? body.comment : null,
    citation_ref: typeof body.citation_ref === 'string' ? body.citation_ref : null,
    metadata: body.metadata && typeof body.metadata === 'object' ? (body.metadata as Record<string, unknown>) : {},
    input_text: typeof body.input_text === 'string' ? body.input_text : null,
    output_text: typeof body.output_text === 'string' ? body.output_text : null,
    input_hash: typeof body.input_hash === 'string' ? body.input_hash : null,
    output_hash: typeof body.output_hash === 'string' ? body.output_hash : null,
    snapshot: body.snapshot && typeof body.snapshot === 'object' ? (body.snapshot as Record<string, unknown>) : null,
  };
  try {
    const result = await createFeedback({ tenantId: tenantOf(actor), userId: actor.id, feedback });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/** DELETE /api/v1/kernel/quality/feedback?id=... — 撤回（软删） */
export async function DELETE(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const id = url.searchParams.get('id') ?? '';
  if (!id) return apiError('id 必填');
  const tenantId = tenantOf(actor);
  try {
    const existing = await getFeedback(tenantId, id);
    if (!existing) return apiError('反馈不存在', 404, 404);
    if (!hasQualityAccess(actor) && existing.user_id !== actor.id) {
      return apiError('只能撤回自己的反馈', 403, 403);
    }
    const item = await withdrawFeedback({
      tenantId,
      id,
      actorId: actor.id,
      reason: url.searchParams.get('reason'),
    });
    return apiSuccess({ item });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
