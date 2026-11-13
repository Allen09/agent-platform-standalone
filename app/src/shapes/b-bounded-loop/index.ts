import { queryDb } from '@/lib/db';
import type { KernelContext } from '@/kernel/contracts';
import { KernelError, isKernelError } from '@/kernel/errors';
import { newId, sha256, stableStringify } from '@/kernel/util';
import type {
  BoundedActionIntent,
  BoundedLoopResult,
  BoundedLoopSpec,
  BoundedLoopStopReason,
  BoundedTurnRecord,
} from './contracts';
import { createLoopGuard } from './guard';

const DEFAULT_STEP_COST = 1;

/** 终止原因 → 对外状态 */
function statusOf(reason: BoundedLoopStopReason): BoundedLoopResult['status'] {
  if (reason === 'completed') return 'completed';
  if (reason === 'approval_pending') return 'waiting_approval';
  if (reason === 'denied' || reason === 'failed') return 'failed';
  return 'stopped';
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const DENIED_CODES = new Set([
  'TOOL_NOT_AUTHORIZED',
  'TOOL_NOT_FOUND',
  'TOOL_MODE_FORBIDDEN',
  'CAPABILITY_NOT_DECLARED',
  'AUTHZ_DENIED',
]);

function isDeniedError(err: unknown): boolean {
  return isKernelError(err) && DENIED_CODES.has(err.code);
}

function isDeniedCode(code: string): boolean {
  return DENIED_CODES.has(code);
}

/**
 * 形态 B（有界自主循环）。
 *
 * 控制流由场景的 decide 决定，但「有界」由内核强制：
 *   - 轮次 / 时间：整轮维度，触发即终止；
 *   - 工具次数 / 预算：只拦工具调用（此时场景仍可选择 finish）；
 *   - 重复动作签名：死循环检测；
 *   - 重复结果摘要：无进展检测；
 *   - 工具调用一律经 ctx.tools（内核授权 + 审计），越权在调用点被拒。
 *
 * 每一轮都写入 shape_b_turns，并同步会话计数；终止时更新 shape_b_sessions，
 * 供执行详情视图按 instance_id 还原全过程。
 */
export async function runBoundedLoop(
  ctx: KernelContext,
  spec: BoundedLoopSpec,
  input: Record<string, unknown>,
): Promise<BoundedLoopResult> {
  if (!ctx.instanceId) {
    throw new KernelError('SHAPE_CONTRACT_VIOLATION', '形态 B 必须在实例上下文内执行');
  }
  const instanceId = ctx.instanceId;
  const sessionId = newId('sb');
  const guard = createLoopGuard(spec.budget);
  const stepCost =
    typeof spec.stepCost === 'number' && Number.isFinite(spec.stepCost) && spec.stepCost >= 0
      ? spec.stepCost
      : DEFAULT_STEP_COST;

  await queryDb(
    `INSERT INTO shape_b_sessions (id, instance_id, tenant_id, step_id, status, budget)
     VALUES ($1,$2,$3,$4,'running',$5::jsonb)`,
    [sessionId, instanceId, ctx.tenantId, spec.stepId, JSON.stringify(guard.budget)],
  );
  await ctx.trace.event('run_linked', 'shape_b.session', {
    session_id: sessionId,
    step_id: spec.stepId,
    budget: guard.budget,
  });

  const turns: BoundedTurnRecord[] = [];
  let scratch: unknown = input;

  const record = async (
    turn: BoundedTurnRecord,
    payload: Record<string, unknown> = {},
  ): Promise<void> => {
    turns.push(turn);
    await queryDb(
      `INSERT INTO shape_b_turns
         (id, session_id, instance_id, tenant_id, turn, action, tool_name, args_digest, result_digest,
          decision, stop_reason, duration_ms, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
      [
        newId('sbt'),
        sessionId,
        instanceId,
        ctx.tenantId,
        turn.turn,
        turn.action,
        turn.tool ?? null,
        turn.argsDigest ?? null,
        turn.resultDigest ?? null,
        turn.decision,
        turn.stopReason ?? null,
        turn.durationMs,
        JSON.stringify(payload),
      ],
    );
    const snap = guard.snapshot();
    await queryDb(
      `UPDATE shape_b_sessions
       SET steps = $2, tool_calls = $3, cost_units = $4, updated_at = NOW()
       WHERE id = $1`,
      [sessionId, snap.steps, snap.toolCalls, snap.costUnits],
    );
    await ctx.trace.event('loop_turn', 'shape_b.turn', {
      session_id: sessionId,
      turn: turn.turn,
      action: turn.action,
      tool: turn.tool ?? null,
      decision: turn.decision,
      stop_reason: turn.stopReason ?? null,
    });
  };

  const stop = async (
    stopReason: BoundedLoopStopReason,
    extra: { output?: unknown; approvalId?: string; error?: string } = {},
  ): Promise<BoundedLoopResult> => {
    const status = statusOf(stopReason);
    const snap = guard.snapshot();
    await queryDb(
      `UPDATE shape_b_sessions
       SET status = $2, stop_reason = $3, steps = $4, tool_calls = $5, cost_units = $6,
           error = $7, ended_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [sessionId, status, stopReason, snap.steps, snap.toolCalls, snap.costUnits, extra.error ?? null],
    );
    try {
      await ctx.audit.append({
        category: stopReason === 'denied' ? 'denied' : 'decision',
        action: 'shape_b.loop_stopped',
        actor: { id: ctx.actor.id, role: ctx.actor.role },
        resourceType: 'kernel_instance',
        resourceId: instanceId,
        instanceId,
        runId: sessionId,
        result: status === 'failed' ? 'failure' : 'success',
        payload: {
          session_id: sessionId,
          step_id: spec.stepId,
          status,
          stop_reason: stopReason,
          steps: snap.steps,
          tool_calls: snap.toolCalls,
          cost_units: snap.costUnits,
          duration_ms: snap.durationMs,
          approval_id: extra.approvalId ?? null,
          error: extra.error ?? null,
        },
      });
    } catch (err) {
      // 审计写失败不能把「已终止」变成「看起来还在跑」
      console.warn('[shape/b] stop audit failed:', messageOf(err));
    }
    await ctx.trace.event('loop_stopped', 'shape_b.stopped', {
      session_id: sessionId,
      status,
      stop_reason: stopReason,
      steps: snap.steps,
      tool_calls: snap.toolCalls,
      cost_units: snap.costUnits,
      duration_ms: snap.durationMs,
    });

    return {
      sessionId,
      status,
      stopReason,
      steps: snap.steps,
      toolCalls: snap.toolCalls,
      costUnits: snap.costUnits,
      durationMs: snap.durationMs,
      turns,
      ...extra,
    };
  };

  for (;;) {
    // 受限代码执行也计入统一计量（工具出口只覆盖声明工具，沙箱由形态 runner 记账）
    const meterSandbox = async (ok: boolean): Promise<void> => {
      try {
        await ctx.meter.record('tool_calls', 1);
        if (ok) await ctx.meter.record('cost_units', 1);
      } catch (err) {
        console.warn('[shape/b] meter record failed:', messageOf(err));
      }
    };

    // ---- 整轮维度闸门：步数 / 时间 ----
    const preStop = guard.beforeTurn();
    if (preStop) {
      await record({
        turn: guard.snapshot().steps + 1,
        action: 'stop',
        decision: 'stopped',
        stopReason: preStop,
        durationMs: 0,
      });
      return stop(preStop);
    }

    const turnNo = guard.snapshot().steps + 1;
    const decideStarted = Date.now();
    let intent: BoundedActionIntent;
    try {
      intent = await spec.decide(ctx, { turn: turnNo, scratch, history: turns.slice() });
    } catch (err) {
      guard.beginTurn(sha256(`decide_error|${messageOf(err)}`));
      const denied = isDeniedError(err);
      await record({
        turn: turnNo,
        action: 'fail',
        decision: denied ? 'denied' : 'failed',
        stopReason: denied ? 'denied' : 'failed',
        durationMs: Date.now() - decideStarted,
      });
      return stop(denied ? 'denied' : 'failed', { error: messageOf(err) });
    }

    // ---- 动作签名：死循环检测 ----
    const signature = sha256(
      stableStringify({
        action: intent.action,
        tool: intent.tool ?? null,
        args: intent.args ?? null,
        code:
          intent.action === 'code'
            ? {
                language: intent.code?.language ?? null,
                source: intent.code?.source ?? null,
                input: intent.code?.input ?? null,
              }
            : null,
      }),
    );
    const repeatStop = guard.beginTurn(signature);
    guard.addCost(stepCost);
    if (repeatStop) {
      await record({
        turn: turnNo,
        action: 'stop',
        decision: 'stopped',
        stopReason: repeatStop,
        durationMs: Date.now() - decideStarted,
      });
      return stop(repeatStop);
    }

    if (intent.action === 'tool') {
      // ---- 工具维度闸门：调用次数 / 预算 ----
      const toolStop = guard.beforeToolCall();
      if (toolStop) {
        await record({
          turn: turnNo,
          action: 'stop',
          tool: intent.tool ?? null,
          decision: 'stopped',
          stopReason: toolStop,
          durationMs: Date.now() - decideStarted,
        });
        return stop(toolStop);
      }
      if (!intent.tool) {
        await record({
          turn: turnNo,
          action: 'fail',
          decision: 'failed',
          stopReason: 'failed',
          durationMs: Date.now() - decideStarted,
        });
        return stop('failed', { error: 'action=tool 但未给出 tool 名称' });
      }
      const toolName = intent.tool;

      const args = intent.args ?? {};
      const argsDigest = sha256(stableStringify(args));
      const toolStarted = Date.now();

      // 统一工具出口：鉴权 / 入参结构 / 只读写 / 超时 / 出参结构 / 截断 / 审计都在内核内完成
      const outcome = await ctx.tools.call(toolName, args);

      if (!outcome.ok) {
        guard.recordToolCall(outcome.tool?.cost ?? 1);
        const denied = isDeniedCode(outcome.error.code);
        await record(
          {
            turn: turnNo,
            action: 'tool',
            tool: toolName,
            argsDigest,
            decision: denied ? 'denied' : 'failed',
            stopReason: denied ? 'denied' : 'failed',
            durationMs: Date.now() - toolStarted,
          },
          { args, error_code: outcome.error.code, error: outcome.error.message },
        );
        return stop(denied ? 'denied' : 'failed', {
          error: `${outcome.error.code}: ${outcome.error.message}`,
        });
      }

      guard.recordToolCall(outcome.tool.cost);
      const resultDigest = sha256(stableStringify(outcome.output ?? null));
      const progressStop = guard.recordResult(resultDigest);

      await record(
        {
          turn: turnNo,
          action: 'tool',
          tool: toolName,
          argsDigest,
          resultDigest,
          decision: 'allowed',
          durationMs: Date.now() - toolStarted,
        },
        {
          args,
          mode: outcome.tool.mode,
          truncated: outcome.truncated,
          duration_ms: outcome.durationMs,
        },
      );

      scratch = outcome.output;

      if (progressStop) return stop(progressStop, { output: outcome.output });
      if (guard.overBudget()) return stop('budget_limit', { output: outcome.output });
      continue;
    }

    // ---- 受限代码执行：走内核 sandbox（code-exec），不是桩 ----
    if (intent.action === 'code') {
      const toolStop = guard.beforeToolCall();
      if (toolStop) {
        await record({
          turn: turnNo,
          action: 'stop',
          tool: 'sandbox',
          decision: 'stopped',
          stopReason: toolStop,
          durationMs: Date.now() - decideStarted,
        });
        return stop(toolStop);
      }
      const code = intent.code;
      if (!code || typeof code.source !== 'string' || !code.source.trim()) {
        await record({
          turn: turnNo,
          action: 'fail',
          decision: 'failed',
          stopReason: 'failed',
          durationMs: Date.now() - decideStarted,
        });
        return stop('failed', { error: 'action=code 但未给出可执行源码' });
      }

      const codeStarted = Date.now();
      guard.recordToolCall(1);
      try {
        const result = await ctx.sandbox.run({
          language: code.language,
          code: code.source,
          stdin: code.input,
          timeoutMs: Math.min(Math.max(code.timeoutMs ?? 5_000, 100), 30_000),
        });
        if (!result.ok) {
          await meterSandbox(false);
          const errorText = `${result.errorCode ?? 'SANDBOX_FAILED'}: ${result.message ?? '代码执行失败'}`;
          await record(
            {
              turn: turnNo,
              action: 'code',
              tool: `sandbox:${code.language}`,
              decision: 'failed',
              stopReason: 'failed',
              durationMs: Date.now() - codeStarted,
            },
            {
              language: code.language,
              error_code: result.errorCode ?? 'SANDBOX_FAILED',
              error: errorText,
              stderr: result.stderr,
            },
          );
          return stop('failed', { error: errorText });
        }

        const output = result.output ?? { stdout: result.stdout };
        await meterSandbox(true);
        const resultDigest = sha256(stableStringify(output));
        const progressStop = guard.recordResult(resultDigest);
        await record(
          {
            turn: turnNo,
            action: 'code',
            tool: `sandbox:${code.language}`,
            resultDigest,
            decision: 'allowed',
            durationMs: Date.now() - codeStarted,
          },
          {
            language: code.language,
            duration_ms: result.durationMs,
            stdout_bytes: Buffer.byteLength(result.stdout, 'utf8'),
          },
        );

        scratch = output;
        if (progressStop) return stop(progressStop, { output });
        if (guard.overBudget()) return stop('budget_limit', { output });
        continue;
      } catch (err) {
        await meterSandbox(false);
        const denied = isDeniedError(err);
        await record(
          {
            turn: turnNo,
            action: 'code',
            tool: `sandbox:${code.language}`,
            decision: denied ? 'denied' : 'failed',
            stopReason: denied ? 'denied' : 'failed',
            durationMs: Date.now() - codeStarted,
          },
          { language: code.language, error: messageOf(err) },
        );
        return stop(denied ? 'denied' : 'failed', { error: messageOf(err) });
      }
    }

    if (intent.action === 'finish') {
      await record({
        turn: turnNo,
        action: 'finish',
        decision: 'completed',
        durationMs: Date.now() - decideStarted,
      });
      return stop('completed', { output: intent.output });
    }

    if (intent.action === 'wait_approval') {
      try {
        const approval = await ctx.approval.open({
          instanceId,
          stepId: spec.stepId,
          runId: sessionId,
          nodeId: `turn-${turnNo}`,
          prompt: intent.prompt ?? spec.prompt,
          payload: { step_id: spec.stepId, session_id: sessionId, turn: turnNo },
          assigneeRule: intent.assigneeRule ?? spec.assigneeRule,
          timeoutSeconds: intent.timeoutSeconds ?? spec.timeoutSeconds,
          timeoutAction: intent.timeoutAction ?? spec.timeoutAction,
        });
        await record({
          turn: turnNo,
          action: 'wait_approval',
          decision: 'waiting_approval',
          stopReason: 'approval_pending',
          durationMs: Date.now() - decideStarted,
        });
        return stop('approval_pending', { approvalId: approval.id });
      } catch (err) {
        await record({
          turn: turnNo,
          action: 'fail',
          decision: 'failed',
          stopReason: 'failed',
          durationMs: Date.now() - decideStarted,
        });
        return stop('failed', { error: messageOf(err) });
      }
    }

    await record({
      turn: turnNo,
      action: 'fail',
      decision: 'failed',
      stopReason: 'failed',
      durationMs: Date.now() - decideStarted,
    });
    return stop('failed', { error: intent.reason ?? '场景判定失败' });
  }
}
