import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { toErrorResponse } from '@/kernel';
import type { KernelActor } from '@/kernel/contracts';
import { findAdmittedPack } from '@/kernel/registry';
import {
  arbitrateProposal,
  createProposal,
  executeProposal,
  submitProposal,
} from '@/kernel/proposal';
import { parseIntentParams, requiredInputFields, resolveScenarioCandidates } from '@/kernel/proposal/intent';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

function toKernelActor(
  actor: NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>,
): KernelActor {
  return {
    id: actor.id,
    role: actor.role,
    teamId: actor.team_id,
    tenantId: actor.tenant_id,
    email: actor.email,
  };
}

/**
 * POST /api/v1/kernel/intents
 *
 * 自然语言 → 实例的入口。复用既有「提议对象 + 仲裁」链路，不另造平行通道：
 *   解析场景与入参 → createProposal → submitProposal → arbitrateProposal
 *     · allow            → executeProposal 起实例
 *     · require_approval → 返回审批卡（实例与审批单在仲裁阶段已创建）
 *     · reject           → 返回拒绝结论与可读原因
 *
 * body: {
 *   message: string,              // 必填，自然语言
 *   scenario_key?: string,        // 已确认的场景；不传则解析候选
 *   params?: Record<string, unknown>, // 人工确认后补齐的入参
 *   confirm?: boolean,            // 候选/缺参被确认后置 true，才会创建提议
 *   execute?: boolean             // 默认 true：allow 时直接起实例
 * }
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role === 'viewer') return apiError('只读角色不能发起实例', 403, 403);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('请求体必须是 JSON 对象');
  }

  const message = String(body.message ?? '').trim();
  if (!message) return apiError('message 必填');

  const kernelActor = toKernelActor(actor);
  const tenantId = kernelActor.tenantId ?? kernelActor.teamId ?? 't-default';

  try {
    await ensureKernelBooted();

    let scenarioKey = body.scenario_key ? String(body.scenario_key).trim() : '';
    const candidates = await resolveScenarioCandidates(message, tenantId);
    let selectionReason: string | null = null;

    if (!scenarioKey) {
      if (candidates.length === 0) {
        return Response.json({
          code: 0,
          msg: 'success',
          data: {
            stage: 'needs_scenario',
            needs_confirmation: true,
            reason: 'no_match',
            message: '没有匹配到已启用的场景，请指定场景后重试',
            candidates: [],
          },
        });
      }
      const [top, second] = candidates;
      // 只命中一个且分数够高才自动选中；并列第一或低分一律让人确认
      const ambiguous = top.score < 25 || (second !== undefined && second.score === top.score);
      if (ambiguous) {
        return Response.json({
          code: 0,
          msg: 'success',
          data: {
            stage: 'needs_scenario',
            needs_confirmation: true,
            reason: 'ambiguous_scenario',
            message: '无法唯一确定场景，请选择候选后再发起',
            candidates,
          },
        });
      }
      scenarioKey = top.scenario_key;
      selectionReason = top.reasons.join('；');
    }

    const pack = findAdmittedPack(scenarioKey);
    if (!pack) {
      return Response.json(
        {
          code: 1,
          msg: `场景未准入：${scenarioKey}`,
          data: { error_code: 'SCENARIO_NOT_ADMITTED', details: { scenario_key: scenarioKey, candidates } },
        },
        { status: 404 },
      );
    }

    const required = requiredInputFields(pack.manifest);
    const parsed = parseIntentParams(message, required);
    const supplied =
      body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};
    const params = { ...parsed.params, ...supplied };
    const missing = required.filter((field) => {
      const value = params[field];
      return value === undefined || value === null || value === '';
    });
    if (missing.length > 0 && body.confirm !== true) {
      return Response.json({
        code: 0,
        msg: 'success',
        data: {
          stage: 'needs_params',
          needs_confirmation: true,
          reason: 'missing_params',
          message: '还缺少必填入参，请补齐后确认',
          scenario: {
            scenario_key: pack.manifest.key,
            version: pack.manifest.version,
            primary_shape: pack.manifest.primary_shape,
          },
          candidates,
          params,
          missing,
        },
      });
    }

    const proposal = await createProposal({
      actor: kernelActor,
      scenarioKey,
      intent: message,
      params,
      content: { message, scenario_key: scenarioKey, parser: 'deterministic', selection_reason: selectionReason },
      source: 'intent',
    });
    await submitProposal(kernelActor, proposal.id);
    const arbitrated = await arbitrateProposal(kernelActor, proposal.id);

    if (arbitrated.policyDecision === 'allow' && body.execute !== false) {
      const { proposal: executed, run } = await executeProposal(kernelActor, arbitrated.id);
      const result = run as { instanceId?: string; state?: string; result?: unknown };
      return apiSuccess({
        stage: 'executed',
        decision: 'allow',
        executed: true,
        proposal: executed,
        instance_id: result?.instanceId ?? executed.instanceId,
        state: result?.state ?? null,
        result: result?.result ?? null,
      });
    }

    if (arbitrated.policyDecision === 'require_approval') {
      return apiSuccess({
        stage: 'awaiting_approval',
        decision: 'require_approval',
        executed: false,
        proposal: arbitrated,
        instance_id: arbitrated.instanceId,
        approval_id: arbitrated.approvalId,
        arbitration: arbitrated.arbitration,
        message: '策略要求人工确认，审批卡已生成，请到「治理内核 → 审批待办」处理',
      });
    }

    return apiSuccess({
      stage: 'rejected',
      decision: arbitrated.policyDecision ?? 'reject',
      executed: false,
      proposal: arbitrated,
      arbitration: arbitrated.arbitration,
      message: '策略拒绝该提议，未起实例',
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

