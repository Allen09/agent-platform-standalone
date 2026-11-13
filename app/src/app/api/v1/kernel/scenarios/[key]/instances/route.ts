import { getCurrentUser } from '@/lib/auth';
import { apiError } from '@/lib/db';
import { findAdmittedPack, startScenario, toErrorResponse, type KernelActor } from '@/kernel';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/scenarios/{key}/instances
 *
 * 通用场景启动入口：路由不知道任何业务字段，body 原样作为 payload 交给场景入口处理器。
 * 新增场景不需要新增路由、不需要改这里。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能发起场景', 403, 403);

  const { key } = await params;

  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError('请求体必须是 JSON 对象');
  }

  try {
    await ensureKernelBooted();
    const pack = findAdmittedPack(key);
    if (!pack) return apiError(`场景未准入：${key}`, 404, 404);

    const kernelActor: KernelActor = {
      id: actor.id,
      role: actor.role,
      teamId: actor.team_id,
      tenantId: actor.tenant_id,
      email: actor.email,
    };

    const started = await startScenario(pack, kernelActor, body as Record<string, unknown>);

    // 启动闸门拒绝：实例已进入 gate.on_reject 并关单，HTTP 明确返回 403。
    if (started.gate?.decision === 'reject') {
      return Response.json(
        {
          code: 1,
          msg: started.gate.constraintNote ?? '场景启动被策略拒绝',
          data: {
            error_code: 'POLICY_REJECTED',
            instance_id: started.instanceId,
            state: started.state,
            details: { gate: 'scenario_start', arbitration: started.gate },
          },
        },
        { status: 403 },
      );
    }

    return Response.json({
      code: 0,
      msg: 'success',
      data: {
        instance_id: started.instanceId,
        state: started.state,
        result: started.result,
        gate: started.gate ?? null,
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
