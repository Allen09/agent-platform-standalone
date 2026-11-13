import { queryDb } from '@/lib/db';
import type { JobApi, JobRecord } from '../contracts';
import { newId } from '../util';
import { deliverDeclaredNotification, loadNotifyDeclarationFromDb } from '../notify/declared';
import { scanDeadLetterBacklog } from '../notify';

interface JobRow {
  id: string;
  kind: string;
  status: JobRecord['status'];
  payload: Record<string, unknown>;
  run_at: Date | string;
  attempts: number;
  max_attempts: number;
  instance_id: string | null;
}

function mapJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    payload: row.payload ?? {},
    runAt: new Date(row.run_at).toISOString(),
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    instanceId: row.instance_id,
  };
}

/**
 * 队列与重试（至少一次 + 幂等键 + SKIP LOCKED）。
 *
 * K1 使用方：形态 E 的审批超时任务（`approval.timeout`）。
 * 扫描器并非只依赖队列：即使任务丢失，`sweepApprovals` 也会按 deadline 兜底，
 * 两条路径都通过 CAS 收敛，不会重复决策。
 */
export function createJobsApi(tenantId: string): JobApi {
  return {
    async enqueue(input) {
      const id = newId('kjob');
      const runAt = (input.runAt ?? new Date()).toISOString();
      const { rows } = await queryDb<JobRow>(
        `INSERT INTO kernel_jobs
           (id, tenant_id, kind, idempotency_key, payload, run_at, max_attempts, instance_id)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
         ON CONFLICT DO NOTHING
         RETURNING id, kind, status, payload, run_at, attempts, max_attempts, instance_id`,
        [
          id,
          tenantId,
          input.kind,
          input.idempotencyKey ?? null,
          JSON.stringify(input.payload ?? {}),
          runAt,
          input.maxAttempts ?? 3,
          input.instanceId ?? null,
        ],
      );
      if (rows[0]) return mapJob(rows[0]);

      // 幂等命中：返回既有任务
      const existing = await queryDb<JobRow>(
        `SELECT id, kind, status, payload, run_at, attempts, max_attempts, instance_id
         FROM kernel_jobs
         WHERE tenant_id = $1 AND kind = $2 AND idempotency_key = $3
         LIMIT 1`,
        [tenantId, input.kind, input.idempotencyKey ?? null],
      );
      if (!existing.rows[0]) {
        // 唯一可能是 id 主键碰撞（概率极低），直接重试一次插入语义
        throw new Error('job enqueue failed');
      }
      return mapJob(existing.rows[0]);
    },

    async claimDue(kind, limit, workerId, leaseSeconds = 300) {
      // 先回收租约过期的 running 任务（进程崩溃后的恢复路径）
      await queryDb(
        `UPDATE kernel_jobs
         SET status = 'queued', locked_by = NULL, locked_until = NULL, updated_at = NOW()
         WHERE tenant_id = $2 AND kind = $1 AND status = 'running' AND locked_until IS NOT NULL AND locked_until < NOW()`,
        [kind, tenantId],
      );
      const { rows } = await queryDb<JobRow>(
        `UPDATE kernel_jobs
         SET status = 'running',
             attempts = attempts + 1,
             locked_by = $3,
             locked_until = NOW() + ($4 || ' seconds')::interval,
             updated_at = NOW()
         WHERE id IN (
           SELECT id FROM kernel_jobs
           WHERE tenant_id = $5 AND kind = $1 AND status = 'queued' AND run_at <= NOW()
           ORDER BY run_at ASC
           FOR UPDATE SKIP LOCKED
           LIMIT $2
         )
         RETURNING id, kind, status, payload, run_at, attempts, max_attempts, instance_id`,
        [kind, limit, workerId, String(leaseSeconds), tenantId],
      );
      return rows.map(mapJob);
    },

    async complete(id) {
      await queryDb(
        `UPDATE kernel_jobs
         SET status = 'succeeded', finished_at = NOW(), updated_at = NOW(),
             locked_by = NULL, locked_until = NULL
         WHERE id = $1 AND tenant_id = $2`,
        [id, tenantId],
      );
    },

    async fail(id, error) {
      const { rows } = await queryDb<{ status: string; instance_id: string | null; kind: string }>(
        `UPDATE kernel_jobs
         SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
             last_error = $2,
             run_at = CASE WHEN attempts >= max_attempts THEN run_at ELSE NOW() + INTERVAL '30 seconds' END,
             finished_at = CASE WHEN attempts >= max_attempts THEN NOW() ELSE NULL END,
             locked_by = NULL,
             locked_until = NULL,
             updated_at = NOW()
         WHERE id = $1 AND tenant_id = $3
         RETURNING status, instance_id, kind`,
        [id, error.slice(0, 1000), tenantId],
      );
      if (rows[0]?.status === 'dead') {
        const job = rows[0];
        // 死信按场景 manifest 的异常回退通知声明投递；无实例上下文时走租户默认管理员
        let scenarioKey: string | null = null;
        if (job.instance_id) {
          const instance = await queryDb<{ scenario_key: string }>(
            `SELECT scenario_key FROM kernel_instances WHERE id = $1 AND tenant_id = $2`,
            [job.instance_id, tenantId],
          );
          scenarioKey = instance.rows[0]?.scenario_key ?? null;
        }
        const declaration = scenarioKey
          ? await loadNotifyDeclarationFromDb(scenarioKey).catch(() => null)
          : null;
        await deliverDeclaredNotification({
          tenantId,
          scenarioKey,
          instanceId: job.instance_id,
          declaration,
          eventKey: 'jobs.dead_letter',
          title: `任务进入死信：${job.kind}`,
          body: error,
          payload: { job_id: id, kind: job.kind },
          resourceType: 'kernel_job',
          resourceId: id,
        }).catch(() => undefined);
        // 触发点：死信积压（同一租户 10 分钟内只提醒一次）
        await scanDeadLetterBacklog(tenantId).catch((err) => {
          console.warn(
            '[kernel/jobs] dead letter scan failed:',
            err instanceof Error ? err.message : String(err),
          );
        });
      }
    },

    async cancel(id) {
      await queryDb(
        `UPDATE kernel_jobs
         SET status = 'cancelled', finished_at = NOW(), updated_at = NOW(),
             locked_by = NULL, locked_until = NULL
         WHERE id = $1 AND status IN ('queued','running') AND tenant_id = $2`,
        [id, tenantId],
      );
    },
  };
}
