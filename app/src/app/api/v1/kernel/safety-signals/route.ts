import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import { listSignalValues, normalizeSignalKey, upsertSignalValue } from '@/kernel/interlock';

export const runtime = 'nodejs';

const QUALITIES = ['good', 'uncertain', 'bad'];

/** GET /api/v1/kernel/safety-signals?limit=200 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const url = new URL(request.url);
  const limit = Number(url.searchParams.get('limit') ?? 200);
  try {
    const items = await listSignalValues(tenantOf(actor), limit);
    return apiSuccess({ items, total: items.length, tenant_id: tenantOf(actor) });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}

/**
 * POST /api/v1/kernel/safety-signals
 * body: { signal_key, line_id?, value_number?, value_boolean?, value_text?, quality?, source? }
 *
 * 平台内信号值写入（member+）；本期不接 PLC/MES，由人工或上游 HTTP 写入。
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('viewer 不能写入安全信号', 403, 403);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体不是合法 JSON', 400, 400);
  }
  const signalKey = normalizeSignalKey(String(body.signal_key ?? ''));
  if (!signalKey) return apiError('signal_key 必填', 400, 400);
  const quality = String(body.quality ?? 'good');
  if (!QUALITIES.includes(quality)) {
    return apiError(`quality 只能是 ${QUALITIES.join(' / ')}`, 400, 400);
  }
  const hasValue =
    body.value_number !== undefined ||
    body.value_boolean !== undefined ||
    body.value_text !== undefined;
  if (!hasValue) return apiError('value_number / value_boolean / value_text 至少提供一个', 400, 400);

  const tenantId = tenantOf(actor);
  try {
    const row = await upsertSignalValue({
      tenantId,
      signalKey,
      lineId: body.line_id === undefined ? null : String(body.line_id),
      valueNumber:
        body.value_number === undefined || body.value_number === null
          ? null
          : Number(body.value_number),
      valueBoolean:
        body.value_boolean === undefined || body.value_boolean === null
          ? null
          : Boolean(body.value_boolean),
      valueText: body.value_text === undefined ? null : String(body.value_text),
      quality: quality as 'good' | 'uncertain' | 'bad',
      source: body.source === undefined ? 'manual' : String(body.source),
    });
    await createAuditApi({ scenarioKey: 'kernel.interlocks', tenantId })
      .append({
        category: 'decision',
        action: 'safety_signal.upserted',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'safety_signal',
        resourceId: `${tenantId}:${signalKey}`,
        payload: { signal_key: signalKey, quality },
      })
      .catch(() => undefined);
    return apiSuccess({ signal: row, tenant_id: tenantId });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
