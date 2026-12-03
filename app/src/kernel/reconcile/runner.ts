import { computeNextRun } from '@/lib/cron';
import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { notifyEvent } from '../notify';
import { computeReconcileDiffs, planConvergence } from './pure';
import {
  applyConvergence,
  claimReconcileTaskRun,
  createReconcileRun,
  finishReconcileRun,
  getReconcileRun,
  loadExistingDiffStates,
  loadExternalRows,
  loadInternalRows,
  markTaskFailed,
  markTaskSucceeded,
} from './store';
import type { ReconcileRunSummary, ReconcileRunTrigger } from './types';

/**
 * 执行一轮对账。
 *
 * 调度与手工触发共用同一入口：
 *   1) 先抢占任务（同一任务串行，进程崩溃 15 分钟后可重入）；
 *   2) 落一条 running 运行记录，失败也可见；
 *   3) 读内部/外部数据 → 计算 → 按指纹收敛；
 *   4) 成功/失败回写任务状态；失败额外发通知并写审计。
 *
 * 不抛数据源异常：调用方（调度 tick / 手工接口）通过 summary.run.status 判断。
 */
export async function runReconcileTask(input: {
  tenantId: string;
  taskId: string;
  trigger: ReconcileRunTrigger;
  actorId?: string | null;
}): Promise<ReconcileRunSummary> {
  const task = await claimReconcileTaskRun(input.tenantId, input.taskId);
  const run = await createReconcileRun({
    tenantId: input.tenantId,
    task,
    trigger: input.trigger,
  });

  try {
    const internal = await loadInternalRows(task);
    const external = await loadExternalRows(task);
    const computed = computeReconcileDiffs(task, internal.rows, external.rows);
    const existing = await loadExistingDiffStates(task.id);
    const plan = planConvergence(existing, computed.diffs);
    // 结果被截断时不做自动收敛：未出现的差异可能只是没被取到。
    const truncated = computed.truncated || internal.truncated || external.truncated;
    if (truncated) plan.autoResolve = [];
    const convergence = await applyConvergence({
      tenantId: input.tenantId,
      task,
      runId: run.id,
      plan,
    });

    await finishReconcileRun({
      runId: run.id,
      status: 'succeeded',
      result: {
        stats: computed.stats,
        convergence,
        truncated,
        detail: {
          internal_truncated: internal.truncated,
          external_truncated: external.truncated,
          diffs_truncated: computed.truncated,
          stored_diffs: computed.diffs.length,
        },
      },
    });
    await markTaskSucceeded({
      tenantId: input.tenantId,
      taskId: task.id,
      runId: run.id,
    });
    await createAuditApi({ scenarioKey: 'kernel.reconcile', tenantId: input.tenantId })
      .append({
        category: 'decision',
        action: 'reconcile.task_succeeded',
        actor: input.actorId ? { id: input.actorId, role: 'member' } : { id: 'system:scheduler', role: 'admin' },
        resourceType: 'kernel_reconcile_task',
        resourceId: task.id,
        payload: {
          run_id: run.id,
          trigger: input.trigger,
          diff_total: computed.stats.diff_total,
          internal_only: computed.stats.internal_only,
          external_only: computed.stats.external_only,
          field_mismatch: computed.stats.field_mismatch,
          truncated,
        },
      })
      .catch(() => undefined);

    return {
      run: await getReconcileRun(input.tenantId, run.id),
      stats: computed.stats,
      convergence,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await finishReconcileRun({
      runId: run.id,
      status: 'failed',
      error: message.slice(0, 2000),
    }).catch(() => undefined);
    const failures = await markTaskFailed({
      tenantId: input.tenantId,
      taskId: task.id,
      runId: run.id,
      error: message,
    }).catch(() => 1);
    await createAuditApi({ scenarioKey: 'kernel.reconcile', tenantId: input.tenantId })
      .append({
        category: 'error',
        action: 'reconcile.task_failed',
        actor: { id: 'system:reconcile', role: 'admin' },
        resourceType: 'kernel_reconcile_task',
        resourceId: task.id,
        result: 'failure',
        payload: {
          run_id: run.id,
          trigger: input.trigger,
          consecutive_failures: failures,
          error: message.slice(0, 500),
        },
      })
      .catch(() => undefined);
    await notifyReconcileFailure(task, run.id, message, failures).catch(() => undefined);

    return {
      run: await getReconcileRun(input.tenantId, run.id),
      stats: {
        internal_rows: 0,
        external_rows: 0,
        internal_keys: 0,
        external_keys: 0,
        internal_only: 0,
        external_only: 0,
        field_mismatch: 0,
        diff_total: 0,
        duplicate_internal_keys: 0,
        duplicate_external_keys: 0,
        invalid_internal_keys: 0,
        invalid_external_keys: 0,
      },
      convergence: {
        new_diffs: 0,
        updated_diffs: 0,
        reopened_diffs: 0,
        auto_resolved_diffs: 0,
      },
    };
  }
}

async function notifyReconcileFailure(
  task: { id: string; tenant_id: string; task_key: string; name: string },
  runId: string,
  message: string,
  consecutiveFailures: number,
): Promise<void> {
  const { rows } = await queryDb<{ id: string }>(
    `SELECT id FROM users
      WHERE tenant_id = $1 AND role = 'admin' AND status = 'active'
      ORDER BY id ASC
      LIMIT 50`,
    [task.tenant_id],
  );
  await notifyEvent({
    tenantId: task.tenant_id,
    eventKey: 'reconcile.task_failed',
    title: `对账任务失败：${task.name}`,
    body: message.slice(0, 500),
    payload: {
      task_id: task.id,
      task_key: task.task_key,
      run_id: runId,
      consecutive_failures: consecutiveFailures,
    },
    resourceType: 'kernel_reconcile_task',
    resourceId: task.id,
    userIds: rows.map((row) => row.id),
  });
}

interface DueTaskRow {
  id: string;
  tenant_id: string;
  cron_expr: string;
  timezone: string;
  next_run_at: Date | string | null;
}

export interface ReconcileTickResult {
  due: number;
  ran: number;
  failed: number;
  skipped: number;
}

/**
 * 调度器每轮调用：扫描到期的对账任务。
 *
 * 复用 workflow / drift 的 tick 机制，不引入第二套调度框架：
 *   - next_run_at 用 CAS 推进，避免多实例重复触发；
 *   - 单个任务失败隔离，不影响其它任务；
 *   - 具体的串行保护在 runReconcileTask 内（同一任务同一时刻只跑一轮）。
 */
export async function tickReconcile(limit = 5): Promise<ReconcileTickResult> {
  const result: ReconcileTickResult = { due: 0, ran: 0, failed: 0, skipped: 0 };
  if (process.env.RECONCILE_SCHEDULER_DISABLED === '1') return result;

  const { rows } = await queryDb<DueTaskRow>(
    `SELECT id, tenant_id, cron_expr, timezone, next_run_at
       FROM kernel_reconcile_tasks
      WHERE enabled = TRUE
        AND (next_run_at IS NULL OR next_run_at <= NOW())
      ORDER BY next_run_at ASC NULLS FIRST
      LIMIT $1`,
    [Math.max(1, Math.min(20, limit))],
  );
  result.due = rows.length;

  for (const row of rows) {
    const timezone = row.timezone || 'UTC';
    const next = computeNextRun(row.cron_expr, timezone);
    if (!next) {
      await queryDb(
        `UPDATE kernel_reconcile_tasks
            SET enabled = FALSE, last_status = 'failed',
                last_error = $2, next_run_at = NULL, updated_at = NOW()
          WHERE id = $1 AND tenant_id = $3`,
        [row.id, 'cron_expr 无效，已自动停用对账任务', row.tenant_id],
      ).catch(() => undefined);
      result.skipped += 1;
      continue;
    }

    const claim = await queryDb(
      `UPDATE kernel_reconcile_tasks
          SET next_run_at = $2, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $3
          AND (
            ($4::timestamptz IS NULL AND next_run_at IS NULL)
            OR date_trunc('milliseconds', next_run_at) IS NOT DISTINCT FROM
               date_trunc('milliseconds', $4::timestamptz)
          )
        RETURNING id`,
      [row.id, next, row.tenant_id, row.next_run_at],
    );
    if (claim.rowCount === 0) {
      result.skipped += 1;
      continue;
    }

    try {
      const summary = await runReconcileTask({
        tenantId: row.tenant_id,
        taskId: row.id,
        trigger: 'schedule',
      });
      result.ran += 1;
      if (summary.run.status === 'failed') result.failed += 1;
    } catch (err) {
      result.failed += 1;
      console.error(
        '[reconcile] task run failed:',
        row.id,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return result;
}

/** 给手工接口用：立即执行且不改变下一次计划时间 */
export async function runReconcileTaskNow(input: {
  tenantId: string;
  taskId: string;
  actorId: string | null;
}): Promise<ReconcileRunSummary> {
  return runReconcileTask({
    tenantId: input.tenantId,
    taskId: input.taskId,
    trigger: 'manual',
    actorId: input.actorId,
  });
}
