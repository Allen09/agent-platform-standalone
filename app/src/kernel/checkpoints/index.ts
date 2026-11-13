import { queryDb } from '@/lib/db';
import type {
  CheckpointApi,
  CheckpointRecord,
  CheckpointSideEffect,
  CheckpointStatus,
} from '../contracts';
import { KernelError } from '../errors';
import { newId } from '../util';

interface CheckpointRow {
  id: string;
  instance_id: string;
  run_id: string;
  flow_key: string;
  step_index: number;
  step_id: string | null;
  status: CheckpointStatus;
  cursor: Record<string, unknown> | null;
  outputs: unknown[] | null;
  side_effects: CheckpointSideEffect[] | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const COLUMNS = `id, instance_id, run_id, flow_key, step_index, step_id, status,
  cursor, outputs, side_effects, created_at, updated_at`;

function mapCheckpoint(row: CheckpointRow): CheckpointRecord {
  return {
    id: row.id,
    instanceId: row.instance_id,
    runId: row.run_id,
    flowKey: row.flow_key,
    stepIndex: Number(row.step_index),
    stepId: row.step_id,
    status: row.status,
    cursor: row.cursor ?? {},
    outputs: Array.isArray(row.outputs) ? row.outputs : [],
    sideEffects: Array.isArray(row.side_effects) ? row.side_effects : [],
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** 默认 runId：同一实例同一流程只有一份断点 */
export function checkpointRunId(instanceId: string, flowKey: string): string {
  return `flow:${instanceId}:${flowKey}`;
}

/**
 * 断点续跑（内核实现）。
 *
 * 只做四件事：落库、读回、副作用清单、恢复时推进游标。
 * 「恢复后继续还是补偿」由场景声明的 resume 处理器决定，内核不写业务分支。
 */
export function createCheckpointApi(input: {
  scenarioKey: string;
  tenantId: string;
  instanceId: () => string | null;
}): CheckpointApi {
  const { scenarioKey, tenantId, instanceId } = input;

  function requireInstance(): string {
    const id = instanceId();
    if (!id) {
      throw new KernelError('SHAPE_CONTRACT_VIOLATION', '断点能力必须在实例上下文内使用', {
        details: { scenarioKey },
      });
    }
    return id;
  }

  async function load(runId: string): Promise<CheckpointRecord | null> {
    const id = requireInstance();
    const { rows } = await queryDb<CheckpointRow>(
      `SELECT ${COLUMNS} FROM kernel_checkpoints
       WHERE tenant_id = $1 AND instance_id = $2 AND run_id = $3 LIMIT 1`,
      [tenantId, id, runId],
    );
    return rows[0] ? mapCheckpoint(rows[0]) : null;
  }

  return {
    async get(runId) {
      const id = instanceId();
      if (!id) return null;
      if (runId) return load(runId);
      const { rows } = await queryDb<CheckpointRow>(
        `SELECT ${COLUMNS} FROM kernel_checkpoints
         WHERE tenant_id = $1 AND instance_id = $2
         ORDER BY updated_at DESC LIMIT 1`,
        [tenantId, id],
      );
      return rows[0] ? mapCheckpoint(rows[0]) : null;
    },

    async save({ runId, flowKey, stepIndex, stepId, input: cursor, outputs, status }) {
      const id = requireInstance();
      const resolvedRunId = runId ?? checkpointRunId(id, flowKey);
      const { rows } = await queryDb<CheckpointRow>(
        `INSERT INTO kernel_checkpoints
           (id, tenant_id, scenario_key, instance_id, run_id, flow_key, step_index, step_id,
            status, cursor, outputs, side_effects, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,'[]'::jsonb,NOW(),NOW())
         ON CONFLICT (tenant_id, instance_id, run_id) DO UPDATE SET
           flow_key = EXCLUDED.flow_key,
           step_index = EXCLUDED.step_index,
           step_id = EXCLUDED.step_id,
           status = EXCLUDED.status,
           cursor = EXCLUDED.cursor,
           outputs = EXCLUDED.outputs,
           updated_at = NOW()
         RETURNING ${COLUMNS}`,
        [
          newId('ckp'),
          tenantId,
          scenarioKey,
          id,
          resolvedRunId,
          flowKey,
          Math.max(0, Math.floor(Number(stepIndex) || 0)),
          stepId ?? null,
          status ?? 'running',
          JSON.stringify(cursor ?? {}),
          JSON.stringify(Array.isArray(outputs) ? outputs : []),
        ],
      );
      return mapCheckpoint(rows[0]);
    },

    async recordSideEffect(entry) {
      const id = instanceId();
      if (!id) return null;
      const current = await this.get();
      if (!current) return null;
      const next: CheckpointSideEffect[] = [
        ...current.sideEffects,
        {
          stepId: entry.stepId,
          effect: entry.effect,
          key: entry.key ?? null,
          detail: entry.detail ?? null,
          at: new Date().toISOString(),
        },
      ];
      const { rows } = await queryDb<CheckpointRow>(
        `UPDATE kernel_checkpoints
         SET side_effects = $3::jsonb, updated_at = NOW()
         WHERE tenant_id = $1 AND instance_id = $2 AND run_id = $4
         RETURNING ${COLUMNS}`,
        [tenantId, id, JSON.stringify(next), current.runId],
      );
      return rows[0] ? mapCheckpoint(rows[0]) : null;
    },

    async markStepCompleted({ runId, stepId, stepIndex, effect, key }) {
      const id = requireInstance();
      const current = runId ? await load(runId) : await this.get();
      if (!current) {
        throw new KernelError('CHECKPOINT_NOT_FOUND', '断点不存在，无法标记步骤完成', {
          details: { scenarioKey, instanceId: id, runId: runId ?? null },
        });
      }
      const already = current.sideEffects.some(
        (item) => item.stepId === stepId && (item.key ?? null) === (key ?? null),
      );
      const next: CheckpointSideEffect[] = already
        ? current.sideEffects
        : [
            ...current.sideEffects,
            {
              stepId,
              effect: effect ?? 'step_completed',
              key: key ?? null,
              detail: { source: 'resume_probe' },
              at: new Date().toISOString(),
            },
          ];
      const nextIndex =
        stepIndex === undefined
          ? current.stepIndex
          : Math.max(current.stepIndex, Math.floor(Number(stepIndex) || 0));
      const { rows } = await queryDb<CheckpointRow>(
        `UPDATE kernel_checkpoints
         SET step_index = $3, step_id = NULL, side_effects = $4::jsonb, updated_at = NOW()
         WHERE tenant_id = $1 AND instance_id = $2 AND run_id = $5
         RETURNING ${COLUMNS}`,
        [tenantId, id, nextIndex, JSON.stringify(next), current.runId],
      );
      return mapCheckpoint(rows[0]);
    },
  };
}
