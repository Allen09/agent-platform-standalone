import { getCurrentUser } from '@/lib/auth';
import { apiError, queryDb } from '@/lib/db';
import {
  findAdmittedPack,
  resumeScenario,
  toErrorResponse,
  type KernelActor,
} from '@/kernel';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/scenarios/{key}/instances/{id}/resume
 *
 * 断点续跑：进程重启 / 人工恢复后从 checkpoint 继续。
 * 路由不知道任何业务字段；body 原样交给场景声明的 resume 钩子与流程输入。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string; id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能恢复场景', 403, 403);

  const { key, id } = await params;

  let body: Record<string, unknown> = {};
  try {
    const parsed = (await request.json()) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    body = {};
  }

  try {
    await ensureKernelBooted();
    const tenantId = actor.tenant_id ?? actor.team_id ?? 't-default';
    const { rows } = await queryDb<{ scenario_version: string }>(
      `SELECT scenario_version FROM kernel_instances
       WHERE id = $1 AND tenant_id = $2 AND scenario_key = $3 LIMIT 1`,
      [id, tenantId, key],
    );
    const version = rows[0]?.scenario_version;
    if (!version) return apiError(`实例不存在：${id}`, 404, 404);

    const pack = findAdmittedPack(key, version);
    if (!pack) return apiError(`场景版本未加载：${key}@${version}`, 409, 409);

    const kernelActor: KernelActor = {
      id: actor.id,
      role: actor.role,
      teamId: actor.team_id,
      tenantId: actor.tenant_id,
      email: actor.email,
    };

    const resumed = await resumeScenario(pack, id, kernelActor, body);

    return Response.json({
      code: 0,
      msg: 'success',
      data: {
        instance_id: resumed.instanceId,
        state: resumed.state,
        action: resumed.action,
        resumed_from: resumed.resumedFrom,
        result: resumed.result,
      },
    });
  } catch (err) {
    const { status, body: errBody } = toErrorResponse(err);
    return Response.json(
      {
        code: 1,
        msg: errBody.msg,
        data: { error_code: errBody.code, details: errBody.details ?? null },
      },
      { status },
    );
  }
}
