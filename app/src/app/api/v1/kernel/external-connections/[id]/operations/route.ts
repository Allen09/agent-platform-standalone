import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import { executeExternalConnection } from '@/kernel/external';
import type { ExternalOperation } from '@/kernel/adapters/external/contract';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/external-connections/{id}/operations
 * body: { operation: 'read'|'write'|'health', payload?, timeout_ms? }
 *
 * 通用适配器出口：http / modbus-tcp / postgres 共用；失败会累计熔断并写死信。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读用户不能调用外部连接', 403, 403);

  const { id } = await params;
  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const operation = body.operation;
  if (operation !== 'read' && operation !== 'write' && operation !== 'health') {
    return apiError('operation 必须是 read / write / health');
  }
  if (body.payload !== undefined && (typeof body.payload !== 'object' || Array.isArray(body.payload))) {
    return apiError('payload 必须是对象');
  }

  try {
    const result = await executeExternalConnection({
      tenantId: actor.tenant_id ?? 't-default',
      id,
      actorId: actor.id,
      operation: operation as ExternalOperation,
      payload: (body.payload as Record<string, unknown> | undefined) ?? {},
      timeoutMs: body.timeout_ms === undefined ? undefined : Number(body.timeout_ms),
    });
    return apiSuccess(result);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
