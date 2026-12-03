import { queryDb } from '@/lib/db';
import type {
  ApprovalApi,
  AuditApi,
  CompensationApi,
  CompensationHandler,
  CompensationResult,
  CompensationStepRecord,
  CompensationStepStatus,
  KernelActor,
  KernelContext,
  ManifestStep,
} from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
// eslint-disable-next-line no-restricted-imports -- 形态 C 被 kernel/runtime 静态装配；经 @/kernel 公开入口会形成静态环
import { deliverDeclaredNotification, loadNotifyDeclarationFromDb } from '@/kernel/notify/declared';
import { newId } from '@/kernel/util';

interface CompensationRow {
  id: string;
  status: string;
  stop_reason: string | null;
  error: string | null;
  approval_id: string | null;
}

interface StepRow {
  id: string;
  seq: number;
  forward_step_id: string;
  handler: string;
  idempotency_key: string;
  status: CompensationStepStatus;
  attempts: number;
  max_attempts: number;
  duration_ms: number | null;
  error: string | null;
  output: unknown;
}

const STEP_COLUMNS = `id, seq, forward_step_id, handler, idempotency_key, status, attempts,
  max_attempts, duration_ms, error, output`;

function mapStep(row: StepRow): CompensationStepRecord {
  return {
    id: row.id,
    seq: Number(row.seq),
    forwardStepId: row.forward_step_id,
    handler: row.handler,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    error: row.error,
    output: row.output ?? null,
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 形态 C：补偿内核（长事务 / Saga）。
 *
 * 铁律：
 *   1. 反向计划由正向步骤序反转而来，顺序固定，不能由场景随意穿插；
 *   2. 每个补偿步骤都有稳定幂等键（instance + forwardStepId），重复执行不会重复回滚；
 *   3. 执行前先 probe 真实状态（query-before-compensate），已回滚的记 skipped 而不是重放；
 *   4. 单步失败按 maxAttempts 重试，仍失败立即停止，剩余步骤保持 pending；
 *   5. 失败不假装成功：转人工（形态 E 建待办），实例由场景决定停在哪个状态。
 *
 * 不可逆动作在准入期就被拒绝（manifest 步骤 irreversible=true 且声明 compensate），
 * 运行期再做一次防御，避免绕过准入的包执行「假补偿」。
 */
export function createCompensationApi(input: {
  scenarioKey: string;
  tenantId: string;
  actor: KernelActor;
  instanceId: () => string | null;
  audit: AuditApi;
  approval: ApprovalApi;
  steps: ManifestStep[];
  handlers: Record<string, CompensationHandler>;
  getCtx: () => KernelContext;
}): CompensationApi {
  const { scenarioKey, tenantId, actor, instanceId, audit, approval, steps, handlers, getCtx } = input;
  const stepDefs = new Map(steps.map((step) => [step.id, step]));

  function resolvePlan(forwardSteps: { stepId: string }[]) {
    return forwardSteps.map((forward) => {
      const def = stepDefs.get(forward.stepId);
      if (!def) {
        throw new KernelError('COMPENSATION_FAILED', `正向步骤未在 manifest 声明：${forward.stepId}`, {
          details: { scenarioKey, stepId: forward.stepId, stopReason: 'step_not_declared' },
        });
      }
      if (def.irreversible) {
        throw new KernelError('COMPENSATION_IRREVERSIBLE', `不可逆步骤不能注册补偿：${forward.stepId}`, {
          details: { scenarioKey, stepId: forward.stepId, stopReason: 'irreversible_forbidden' },
        });
      }
      if (!def.compensate) {
        throw new KernelError('COMPENSATION_FAILED', `步骤未声明 compensate：${forward.stepId}`, {
          details: { scenarioKey, stepId: forward.stepId, stopReason: 'compensate_not_declared' },
        });
      }
      const handler = handlers[def.compensate];
      if (!handler) {
        throw new KernelError(
          'COMPENSATION_HANDLER_NOT_FOUND',
          `补偿处理器未注册：${def.compensate}`,
          { details: { scenarioKey, stepId: forward.stepId, handler: def.compensate } },
        );
      }
      return { forwardStepId: forward.stepId, compensate: def.compensate, handler };
    });
  }

  async function updateStep(
    id: string,
    fields: {
      status: CompensationStepStatus;
      attempts?: number;
      durationMs?: number | null;
      error?: string | null;
      output?: unknown;
      probeResult?: unknown;
    },
  ): Promise<void> {
    await queryDb(
      `UPDATE shape_c_steps
       SET status = $2,
           attempts = COALESCE($3, attempts),
           duration_ms = $4,
           error = $5,
           output = CASE WHEN $6::jsonb IS NULL THEN output ELSE $6::jsonb END,
           probe_result = CASE WHEN $7::jsonb IS NULL THEN probe_result ELSE $7::jsonb END,
           updated_at = NOW()
       WHERE id = $1`,
      [
        id,
        fields.status,
        fields.attempts ?? null,
        fields.durationMs ?? null,
        fields.error ?? null,
        fields.output === undefined ? null : JSON.stringify(fields.output ?? null),
        fields.probeResult === undefined ? null : JSON.stringify(fields.probeResult ?? null),
      ],
    );
  }

  async function finish(
    id: string,
    status: 'completed' | 'failed' | 'approval_pending',
    stopReason: string,
    error: string | null,
    approvalId: string | null,
  ): Promise<void> {
    await queryDb(
      `UPDATE shape_c_compensations
       SET status = $2, stop_reason = $3, error = $4, approval_id = $5,
           updated_at = NOW(), ended_at = NOW()
       WHERE id = $1`,
      [id, status, stopReason, error, approvalId],
    );
  }

  return {
    async run({ forwardSteps, reason, trigger, maxAttempts }) {
      const currentInstanceId = instanceId();
      if (!currentInstanceId) {
        throw new KernelError('SHAPE_CONTRACT_VIOLATION', '形态 C 必须在实例上下文内执行');
      }
      const ordered = Array.isArray(forwardSteps) ? forwardSteps : [];
      if (ordered.length === 0) {
        return {
          id: '',
          status: 'completed',
          stopReason: 'nothing_to_compensate',
          steps: [],
          approvalId: null,
          error: null,
        };
      }

      // 先整体校验反向计划（任一配置问题都不该产生半截补偿记录）
      const reverse = resolvePlan(ordered).reverse();

      const compensationId = newId('cmp');
      const attemptsLimit = Math.min(Math.max(Number(maxAttempts) || 2, 1), 5);
      await queryDb(
        `INSERT INTO shape_c_compensations
           (id, instance_id, tenant_id, scenario_key, reason, trigger, status, forward_steps, started_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'running',$7::jsonb,NOW(),NOW())`,
        [
          compensationId,
          currentInstanceId,
          tenantId,
          scenarioKey,
          reason ?? null,
          trigger ?? 'manual',
          JSON.stringify(ordered),
        ],
      );
      await audit.append({
        category: 'state_changed',
        action: 'compensation.started',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_compensation',
        resourceId: compensationId,
        instanceId: currentInstanceId,
        payload: {
          reason: reason ?? null,
          trigger: trigger ?? 'manual',
          forward_steps: ordered.map((step) => step.stepId),
          plan: reverse.map((step) => step.forwardStepId),
          max_attempts: attemptsLimit,
        },
      });

      const ctx = getCtx();
      const records: CompensationStepRecord[] = [];
      let failure: { step: StepRow; error: string } | null = null;

      // 先把整份反向计划落库（pending），失败停止时剩余步骤仍可见，不是「没记录」
      const prepared: Array<{
        planStep: (typeof reverse)[number];
        row: StepRow;
        forwardInput: Record<string, unknown>;
      }> = [];
      for (let index = 0; index < reverse.length; index += 1) {
        const planStep = reverse[index];
        const idempotencyKey = `cmp:${currentInstanceId}:${planStep.forwardStepId}`;
        const forward = ordered.find((step) => step.stepId === planStep.forwardStepId);
        const forwardInput = forward?.input ?? {};
        const inserted = await queryDb<StepRow>(
          `INSERT INTO shape_c_steps
             (id, compensation_id, instance_id, tenant_id, seq, forward_step_id, handler, idempotency_key,
              status, attempts, max_attempts, forward_input, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',0,$9,$10::jsonb,NOW(),NOW())
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING ${STEP_COLUMNS}`,
          [
            newId('cps'),
            compensationId,
            currentInstanceId,
            tenantId,
            index + 1,
            planStep.forwardStepId,
            planStep.compensate,
            idempotencyKey,
            attemptsLimit,
            JSON.stringify(forwardInput),
          ],
        );
        let row = inserted.rows[0];
        if (!row) {
          const existing = await queryDb<StepRow>(
            `SELECT ${STEP_COLUMNS} FROM shape_c_steps WHERE idempotency_key = $1 LIMIT 1`,
            [idempotencyKey],
          );
          row = existing.rows[0];
          if (!row) {
            throw new KernelError('COMPENSATION_FAILED', `补偿步骤创建失败：${planStep.forwardStepId}`);
          }
        }
        prepared.push({ planStep, row, forwardInput });
      }

      for (let index = 0; index < prepared.length; index += 1) {
        const { planStep, forwardInput } = prepared[index];
        const idempotencyKey = `cmp:${currentInstanceId}:${planStep.forwardStepId}`;
        let row = prepared[index].row;

        if (row.status === 'succeeded' || row.status === 'skipped') {
          // 同一实例重复补偿：复用既有步骤行（幂等键唯一），已完成的不再执行
          records.push(mapStep(row));
          await audit.append({
            category: 'compensated',
            action: 'compensation.step_reused',
            actor: { id: actor.id, role: actor.role },
            resourceType: 'kernel_compensation_step',
            resourceId: row.id,
            instanceId: currentInstanceId,
            payload: {
              compensation_id: compensationId,
              forward_step_id: planStep.forwardStepId,
              idempotency_key: idempotencyKey,
              previous_status: row.status,
            },
          });
          continue;
        }

        await updateStep(row.id, { status: 'running', attempts: 0, error: null });
        row = { ...row, status: 'running', attempts: 0 };

        // query-before-compensate：先看真实状态，已回滚则跳过
        let probe: { done?: boolean; output?: unknown } | void;
        try {
          probe = await planStep.handler(ctx, {
            instanceId: currentInstanceId,
            compensationId,
            forwardStepId: planStep.forwardStepId,
            compensate: planStep.compensate,
            idempotencyKey,
            phase: 'probe',
            forwardInput,
          });
        } catch (err) {
          const error = messageOf(err);
          await updateStep(row.id, { status: 'failed', attempts: 0, error });
          await audit.append({
            category: 'error',
            action: 'compensation.probe_failed',
            actor: { id: actor.id, role: actor.role },
            resourceType: 'kernel_compensation_step',
            resourceId: row.id,
            instanceId: currentInstanceId,
            result: 'failure',
            payload: {
              compensation_id: compensationId,
              forward_step_id: planStep.forwardStepId,
              handler: planStep.compensate,
              error,
            },
          });
          failure = { step: { ...row, status: 'failed', error }, error };
          records.push(mapStep({ ...row, status: 'failed', error }));
          break;
        }

        if (probe && probe.done === true) {
          await updateStep(row.id, {
            status: 'skipped',
            attempts: 0,
            output: probe.output ?? null,
            probeResult: probe.output ?? { done: true },
            error: null,
          });
          await audit.append({
            category: 'compensated',
            action: 'compensation.step_skipped',
            actor: { id: actor.id, role: actor.role },
            resourceType: 'kernel_compensation_step',
            resourceId: row.id,
            instanceId: currentInstanceId,
            payload: {
              compensation_id: compensationId,
              forward_step_id: planStep.forwardStepId,
              handler: planStep.compensate,
              idempotency_key: idempotencyKey,
              probe: probe.output ?? { done: true },
            },
          });
          records.push(mapStep({ ...row, status: 'skipped', output: probe.output ?? null }));
          continue;
        }

        let succeeded = false;
        let lastError = '';
        let output: unknown = null;
        let usedAttempts = 0;
        const started = Date.now();
        for (let attempt = 1; attempt <= attemptsLimit; attempt += 1) {
          usedAttempts = attempt;
          try {
            const result = await planStep.handler(ctx, {
              instanceId: currentInstanceId,
              compensationId,
              forwardStepId: planStep.forwardStepId,
              compensate: planStep.compensate,
              idempotencyKey,
              phase: 'compensate',
              forwardInput,
            });
            output = result?.output ?? result ?? null;
            succeeded = true;
            break;
          } catch (err) {
            lastError = messageOf(err);
            await updateStep(row.id, {
              status: 'running',
              attempts: attempt,
              error: lastError,
              durationMs: Date.now() - started,
            });
            if (attempt < attemptsLimit) await sleep(50 * attempt);
          }
        }

        const durationMs = Date.now() - started;
        if (!succeeded) {
          await updateStep(row.id, {
            status: 'failed',
            attempts: usedAttempts,
            error: lastError,
            durationMs,
          });
          await audit.append({
            category: 'error',
            action: 'compensation.step_failed',
            actor: { id: actor.id, role: actor.role },
            resourceType: 'kernel_compensation_step',
            resourceId: row.id,
            instanceId: currentInstanceId,
            result: 'failure',
            payload: {
              compensation_id: compensationId,
              forward_step_id: planStep.forwardStepId,
              handler: planStep.compensate,
              idempotency_key: idempotencyKey,
              attempts: usedAttempts,
              max_attempts: attemptsLimit,
              error: lastError,
              remaining: reverse.slice(index + 1).map((step) => step.forwardStepId),
            },
          });
          failure = { step: { ...row, status: 'failed', error: lastError }, error: lastError };
          records.push(
            mapStep({ ...row, status: 'failed', attempts: usedAttempts, error: lastError, duration_ms: durationMs }),
          );
          break;
        }

        await updateStep(row.id, {
          status: 'succeeded',
          attempts: usedAttempts,
          durationMs,
          error: null,
          output,
        });
        await audit.append({
          category: 'compensated',
          action: 'compensation.step_succeeded',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_compensation_step',
          resourceId: row.id,
          instanceId: currentInstanceId,
          payload: {
            compensation_id: compensationId,
            forward_step_id: planStep.forwardStepId,
            handler: planStep.compensate,
            idempotency_key: idempotencyKey,
            attempts: usedAttempts,
            duration_ms: durationMs,
          },
        });
        records.push(
          mapStep({ ...row, status: 'succeeded', attempts: usedAttempts, error: null, duration_ms: durationMs, output }),
        );
      }

      // 失败停止时，剩余步骤仍以 pending 出现在结果里（计划是完整的）
      const recordedIds = new Set(records.map((step) => step.id));
      for (const item of prepared) {
        if (!recordedIds.has(item.row.id)) {
          records.push(mapStep({ ...item.row, status: 'pending' }));
        }
      }
      records.sort((a, b) => a.seq - b.seq);

      if (failure) {
        // 补偿失败不能假装成功：转人工待办，实例保持打开由场景收敛
        await finish(compensationId, 'failed', 'step_failed', failure.error, null);
        let approvalId: string | null = null;
        try {
          const record = await approval.open({
            instanceId: currentInstanceId,
            stepId: 'compensation',
            runId: compensationId,
            nodeId: failure.step.forward_step_id,
            prompt: `补偿失败，需要人工介入：${failure.step.forward_step_id}（${failure.error}）`,
            payload: {
              compensation_id: compensationId,
              forward_step_id: failure.step.forward_step_id,
              handler: failure.step.handler,
              idempotency_key: failure.step.idempotency_key,
              error: failure.error,
              completed_steps: records.filter((r) => r.status === 'succeeded').length,
            },
            assigneeRule: 'admin',
            timeoutSeconds: 172_800,
            timeoutAction: 'reject',
          });
          approvalId = record.id;
          await queryDb(
            `UPDATE shape_c_compensations SET status = 'approval_pending', approval_id = $2, updated_at = NOW() WHERE id = $1`,
            [compensationId, approvalId],
          );
          await audit.append({
            category: 'manual_intervention',
            action: 'compensation.approval_opened',
            actor: { id: actor.id, role: actor.role },
            resourceType: 'kernel_compensation',
            resourceId: compensationId,
            instanceId: currentInstanceId,
            payload: {
              approval_id: approvalId,
              forward_step_id: failure.step.forward_step_id,
              error: failure.error,
            },
          });
          // 触发点：补偿失败转人工 → 站内已由 approval.open 写入，这里按 manifest 声明补投递
          try {
            const declaration = await loadNotifyDeclarationFromDb(scenarioKey);
            await deliverDeclaredNotification({
              tenantId,
              scenarioKey,
              instanceId: currentInstanceId,
              declaration,
              eventKey: 'compensation.manual_required',
              title: `补偿失败转人工：${scenarioKey}@${failure.step.forward_step_id}`,
              body: failure.error,
              payload: {
                compensation_id: compensationId,
                instance_id: currentInstanceId,
                forward_step_id: failure.step.forward_step_id,
                handler: failure.step.handler,
                approval_id: approvalId,
                error: failure.error,
              },
              resourceType: 'kernel_compensation',
              resourceId: compensationId,
              actor: { id: actor.id, role: actor.role },
            });
          } catch (notifyErr) {
            await audit.append({
              category: 'error',
              action: 'compensation.notify_failed',
              actor: null,
              resourceType: 'kernel_compensation',
              resourceId: compensationId,
              instanceId: currentInstanceId,
              result: 'failure',
              payload: { error: messageOf(notifyErr) },
            });
          }
        } catch (err) {
          // 开待办失败也要留证，但原始补偿失败原因不能被覆盖
          await audit.append({
            category: 'error',
            action: 'compensation.approval_open_failed',
            actor: null,
            resourceType: 'kernel_compensation',
            resourceId: compensationId,
            instanceId: currentInstanceId,
            result: 'failure',
            payload: { error: messageOf(err) },
          });
        }

        return {
          id: compensationId,
          status: 'failed',
          stopReason: 'step_failed',
          steps: records,
          approvalId,
          error: failure.error,
        };
      }

      await finish(compensationId, 'completed', 'completed', null, null);
      await audit.append({
        category: 'compensated',
        action: 'compensation.completed',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_compensation',
        resourceId: compensationId,
        instanceId: currentInstanceId,
        payload: {
          reason: reason ?? null,
          steps: records.map((step) => ({
            forward_step_id: step.forwardStepId,
            status: step.status,
            attempts: step.attempts,
            idempotency_key: step.idempotencyKey,
          })),
        },
      });

      return {
        id: compensationId,
        status: 'completed',
        stopReason: 'completed',
        steps: records,
        approvalId: null,
        error: null,
      };
    },
  };
}
