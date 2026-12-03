/**
 * 工作流定时调度器（进程内 tick）
 *
 * 设计约束（对应部署形态：standalone 单进程）：
 *   - 每 60s 扫一次 workflow_schedules 中 next_run_at <= now() 的行
 *   - 补跑策略：只补最近一次 —— 到期即触发一次，随后跳到下一个未来时点，
 *     不会因为停机多日而连环轰炸
 *   - 重叠策略 skip：同一工作流仍有 running 的 run 时，本轮跳过
 *   - 领取用 CAS（UPDATE ... WHERE next_run_at = 旧值），防止重复触发
 */
import { hostname } from 'os';
import type { PoolClient } from 'pg';
import { getDbPool, queryDb } from '@/lib/db';
import { getFileCapabilities } from '@/lib/file-capability';
import { computeNextRun } from '@/lib/cron';
import { evaluateDrift } from '@/lib/mechanism-drift';
import type { GraphData } from '@/app/api/v1/workflows/engine';
import { actorFromUser, runCanvasWorkflow } from '@/app/api/v1/workflows/canvas-runner';

export { validateCron, computeNextRun, previewNextRuns } from '@/lib/cron';

export const SCHEDULER_TICK_MS = 60_000;

export interface ScheduleRow {
  id: string;
  workflow_id: string;
  name: string | null;
  cron_expr: string;
  timezone: string;
  input_json: Record<string, unknown> | null;
  enabled: boolean;
  overlap_policy: string;
  last_run_at: Date | null;
  last_run_id: string | null;
  last_status: string | null;
  last_error: string | null;
  next_run_at: Date | null;
  created_by: string | null;
  created_at: Date | null;
  updated_at: Date | null;
}

async function hasRunningRun(workflowId: string): Promise<boolean> {
  const res = await queryDb(
    `SELECT 1 FROM scn_canvas_workflow_runs
      WHERE workflow_id = $1 AND status = 'running' LIMIT 1`,
    [workflowId],
  ).catch(() => ({ rows: [] as unknown[] }));
  return res.rows.length > 0;
}

/** 真正触发一次执行，并回写 last_* 字段 */
async function fire(schedule: ScheduleRow): Promise<void> {
  const wfRes = await queryDb<{ graph_json: GraphData }>(
    `SELECT graph_json FROM workflows WHERE id = $1`,
    [schedule.workflow_id],
  );
  if (wfRes.rows.length === 0) {
    await queryDb(
      `UPDATE workflow_schedules
       SET last_run_at = NOW(), last_status = 'failed', last_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [schedule.id, '工作流不存在（可能已被删除）'],
    );
    return;
  }

  const graph = wfRes.rows[0].graph_json;
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    await queryDb(
      `UPDATE workflow_schedules
       SET last_run_at = NOW(), last_status = 'failed', last_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [schedule.id, '工作流为空，无法执行'],
    );
    return;
  }

  const actor = await actorFromUser(schedule.created_by, {
    id: 'system:scheduler',
    role: 'member',
  });
  const result = await runCanvasWorkflow({
    workflowId: schedule.workflow_id,
    graph,
    triggerInput: (schedule.input_json ?? {}) as Record<string, unknown>,
    actor,
    detached: true,
  });

  const runId = result.runId ?? '';
  const failed = !result.ok || result.status === 'failed';

  await queryDb(
    `UPDATE workflow_schedules
     SET last_run_at = NOW(), last_run_id = $2, last_status = $3, last_error = $4, updated_at = NOW()
     WHERE id = $1`,
    [
      schedule.id,
      runId,
      failed ? 'failed' : 'success',
      failed ? (result.errorMessage ?? '画布导出或内核启动失败') : null,
    ],
  );
}

/** 处理单条到期调度 */
async function runOne(schedule: ScheduleRow): Promise<void> {
  const next = computeNextRun(schedule.cron_expr, schedule.timezone);
  if (!next) {
    await queryDb(
      `UPDATE workflow_schedules
       SET enabled = FALSE, last_status = 'failed', last_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [schedule.id, 'cron 表达式无效，已自动停用'],
    );
    return;
  }

  // CAS 领取：仅当 next_run_at 仍是我们读到的旧值时才推进，避免重复触发。
  // JS Date 只有毫秒精度，而库里可能是微秒（例如外部写入 NOW()），两侧统一截断到毫秒再比较。
  const claim = await queryDb(
    `UPDATE workflow_schedules
     SET next_run_at = $2, updated_at = NOW()
     WHERE id = $1
       AND date_trunc('milliseconds', next_run_at) IS NOT DISTINCT FROM date_trunc('milliseconds', $3::timestamptz)
     RETURNING id`,
    [schedule.id, next, schedule.next_run_at],
  );
  if (claim.rowCount === 0) return;

  // 重叠跳过：上一次还没跑完
  if (schedule.overlap_policy === 'skip' && (await hasRunningRun(schedule.workflow_id))) {
    await queryDb(
      `UPDATE workflow_schedules
       SET last_run_at = NOW(), last_status = 'skipped', last_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [schedule.id, '上一次执行仍在运行，本次已跳过'],
    );
    return;
  }

  try {
    await fire(schedule);
  } catch (err) {
    await queryDb(
      `UPDATE workflow_schedules
       SET last_run_at = NOW(), last_status = 'failed', last_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [schedule.id, err instanceof Error ? err.message : String(err)],
    ).catch(() => undefined);
  }
}

/**
 * 冷启动预热：调度器位于 instrumentation 链路，不能直接引入 node-only 的文件能力模块，
 * 因此访问一次内部预热路由，让文件能力在 node 运行时完成注册。
 * 已完成注册时直接返回；失败不阻塞调度（真正执行 file 节点时会给出明确中文错误）。
 */
async function ensureFileCapabilities(): Promise<void> {
  if (getFileCapabilities().parseFile) return;
  const port = process.env.PORT || '3000';
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/internal/file-capabilities`, {
      signal: AbortSignal.timeout(5000),
    });
    await res.body?.cancel().catch(() => undefined);
  } catch {
    // 首次 tick 时服务可能尚未开始监听，下一轮 tick 会重试
  }
}

let ticking = false;

/**
 * 跨实例 tick 互斥键（PostgreSQL advisory lock）+ 心跳租约兜底。
 *
 * 选择 pg_try_advisory_lock（会话级）而非 next_run_at 租约的理由：
 *   - 已有的 CAS 只保证"单条任务不被重复领取"，无法阻止两个实例同时扫描/触发整个 tick；
 *     本锁把整个 tick（工作流调度 + 漂移调度）串行化，额外开销是一次锁定查询。
 *   - pg_try_advisory_lock 非阻塞，抢不到锁的实例直接跳过本轮，不排队、不影响主循环。
 *
 * 僵死兜底（不能假设"进程不会僵死"）：
 *   - 会话级 advisory lock 无法被其它会话外部解锁，因此加 scheduler_leases 心跳行：
 *     持锁期间每 10s 用独立连接刷新 heartbeat_at；进程僵死（事件循环阻塞）时心跳停止。
 *   - 抢锁失败的实例发现 heartbeat_at 超过 60s 未更新，即视为陈旧租约，
 *     调 pg_terminate_backend(holder_pid) 断开持锁连接（锁随会话结束释放），随后重试一次抢锁。
 *   - 回收与重试只发生一次，避免多个实例同时 terminate 引发抖动；回收会打 warn 日志作为告警。
 *
 * 生命周期：会话级锁绑定在一条连接上，因此这里从连接池单独取一条 client，
 * 执行 unlock 后才 release；解锁失败时用 release(true) 销毁该连接，
 * 避免把"仍持有会话锁"的连接还回池子导致后续 tick 永久拿不到锁。
 */
export const TICK_LOCK_KEY = 740120260001;
/** 持锁心跳间隔 */
export const TICK_HEARTBEAT_MS = 10_000;
/** 心跳超过该时长未更新即判定持有者僵死 */
export const TICK_STALE_MS = 60_000;

const INSTANCE_ID = process.env.SCHEDULER_INSTANCE_ID || `${hostname()}:${process.pid}`;

export interface TickLockOutcome<T> {
  acquired: boolean;
  /** 本轮是否回收了僵死持有者的锁 */
  reclaimed?: boolean;
  result?: T;
}

export interface TickLeaseInfo {
  holder_pid: number | null;
  holder_instance: string | null;
  heartbeat_at: string | null;
  stale: boolean;
}

/** 读取当前 tick 锁租约（健康检查/诊断用） */
export async function getTickLease(): Promise<TickLeaseInfo | null> {
  const { rows } = await queryDb<{
    holder_pid: number | null;
    holder_instance: string | null;
    heartbeat_at: string | Date | null;
    stale: boolean;
  }>(
    `SELECT holder_pid, holder_instance, heartbeat_at,
            (heartbeat_at < now() - ($2::bigint * INTERVAL '1 millisecond')) AS stale
       FROM public.scheduler_leases WHERE lock_key = $1`,
    [TICK_LOCK_KEY, TICK_STALE_MS],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    holder_pid: row.holder_pid === null ? null : Number(row.holder_pid),
    holder_instance: row.holder_instance,
    heartbeat_at: row.heartbeat_at ? new Date(row.heartbeat_at as string).toISOString() : null,
    stale: Boolean(row.stale),
  };
}

/**
 * 检测并回收陈旧租约（心跳停止超过 TICK_STALE_MS）。
 * 返回 true 表示已强制断开原持有者连接（调用方应重试一次抢锁）。
 */
async function reclaimStaleTickLock(): Promise<boolean> {
  const lease = await getTickLease().catch(() => null);
  if (!lease || !lease.stale || lease.holder_pid === null) return false;
  try {
    const { rows } = await queryDb<{ terminated: boolean }>(
      'SELECT pg_terminate_backend($1) AS terminated',
      [lease.holder_pid],
    );
    const terminated = Boolean(rows[0]?.terminated);
    // 目标 pid 已不存在（连接早已断开）也清掉陈旧租约，让本轮可以正常抢锁
    await queryDb('DELETE FROM public.scheduler_leases WHERE lock_key = $1 AND holder_pid = $2', [
      TICK_LOCK_KEY,
      lease.holder_pid,
    ]).catch(() => undefined);
    console.warn(
      `[scheduler] 检测到僵死 tick 锁持有者（pid=${lease.holder_pid}, instance=${lease.holder_instance ?? '-'}，` +
        `心跳 ${lease.heartbeat_at ?? '-'} 已超 ${TICK_STALE_MS / 1000}s，强制断开=${terminated}）`,
    );
    return true;
  } catch (err) {
    console.warn('[scheduler] 回收陈旧 tick 锁失败：', err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function withTickLock<T>(fn: () => Promise<T>): Promise<TickLockOutcome<T>> {
  const client = await getDbPool().connect();
  let acquired = false;
  let reclaimed = false;
  let holderPid = 0;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let heartbeatClient: PoolClient | null = null;
  try {
    const res = await client.query<{ locked: boolean; pid: number }>(
      'SELECT pg_try_advisory_lock($1) AS locked, pg_backend_pid() AS pid',
      [TICK_LOCK_KEY],
    );
    acquired = Boolean(res.rows[0]?.locked);
    holderPid = Number(res.rows[0]?.pid ?? 0);

    if (!acquired) {
      // 抢不到锁：先判断持有者是否僵死，是则强制断开后重试一次（只重试一次）
      reclaimed = await reclaimStaleTickLock();
      if (reclaimed) {
        const retry = await client.query<{ locked: boolean; pid: number }>(
          'SELECT pg_try_advisory_lock($1) AS locked, pg_backend_pid() AS pid',
          [TICK_LOCK_KEY],
        );
        acquired = Boolean(retry.rows[0]?.locked);
        holderPid = Number(retry.rows[0]?.pid ?? 0);
      }
    }
    if (!acquired) return { acquired: false, reclaimed };

    await client.query(
      `INSERT INTO public.scheduler_leases (lock_key, holder_pid, holder_instance, acquired_at, heartbeat_at)
       VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (lock_key) DO UPDATE SET
         holder_pid = EXCLUDED.holder_pid,
         holder_instance = EXCLUDED.holder_instance,
         acquired_at = EXCLUDED.acquired_at,
         heartbeat_at = now()`,
      [TICK_LOCK_KEY, holderPid, INSTANCE_ID],
    );

    // 心跳必须用独立连接：tick 主连接可能长时间被业务查询占用，且单连接不能并发执行
    heartbeatClient = await getDbPool().connect();
    heartbeatTimer = setInterval(() => {
      heartbeatClient
        ?.query(
          `UPDATE public.scheduler_leases SET heartbeat_at = now()
            WHERE lock_key = $1 AND holder_pid = $2`,
          [TICK_LOCK_KEY, holderPid],
        )
        .catch((err) => {
          console.warn('[scheduler] tick 锁心跳写入失败：', err instanceof Error ? err.message : String(err));
        });
    }, TICK_HEARTBEAT_MS);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

    const result = await fn();
    return { acquired: true, reclaimed, result };
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (heartbeatClient) heartbeatClient.release();
    if (acquired) {
      try {
        await client.query('DELETE FROM public.scheduler_leases WHERE lock_key = $1 AND holder_pid = $2', [
          TICK_LOCK_KEY,
          holderPid,
        ]);
        await client.query('SELECT pg_advisory_unlock($1)', [TICK_LOCK_KEY]);
        client.release();
      } catch {
        // 解锁失败：销毁连接，锁随连接关闭自动释放
        client.release(true);
      }
    } else {
      client.release();
    }
  }
}

// ========== 漂移评估调度（复用同一 tick，不引入新框架） ==========

export interface DriftScheduleRow {
  id: string;
  model_id: string;
  output_code: string;
  window_days: number | string;
  timezone: string | null;
  schedule_cron: string;
  next_run_at: Date | null;
}

/** 处理单条到期漂移评估：CAS 领取后调用 evaluateDrift，失败隔离在本行 */
async function runDriftOne(config: DriftScheduleRow): Promise<void> {
  const timezone = config.timezone || 'UTC';
  const next = computeNextRun(config.schedule_cron, timezone);
  if (!next) {
    await queryDb(
      `UPDATE mechanism_drift_configs
       SET enabled = FALSE, last_status = 'failed', last_error = $2, next_run_at = NULL, updated_at = NOW()
       WHERE id = $1`,
      [config.id, 'schedule_cron 无效，已自动停用漂移调度'],
    );
    return;
  }

  const claim = await queryDb(
    `UPDATE mechanism_drift_configs
     SET next_run_at = $2, updated_at = NOW()
     WHERE id = $1
       AND (
         ($3::timestamptz IS NULL AND next_run_at IS NULL)
         OR date_trunc('milliseconds', next_run_at) = date_trunc('milliseconds', $3::timestamptz)
       )
     RETURNING id`,
    [config.id, next, config.next_run_at],
  );
  if (claim.rowCount === 0) return;

  try {
    const result = await evaluateDrift(config.model_id, {
      window_days: Number(config.window_days) || undefined,
      output_code: config.output_code === '*' ? undefined : config.output_code,
      persist_alert: true,
    });
    const alerts = Array.isArray(result.alerts) ? result.alerts.length : 0;
    await queryDb(
      `UPDATE mechanism_drift_configs
       SET last_run_at = NOW(), last_status = $2, last_error = NULL, updated_at = NOW()
       WHERE id = $1`,
      [config.id, alerts > 0 ? 'alert' : 'success'],
    );
  } catch (err) {
    // 单个模型的漂移评估失败不能影响其他调度或主进程
    await queryDb(
      `UPDATE mechanism_drift_configs
       SET last_run_at = NOW(), last_status = 'failed', last_error = $2, updated_at = NOW()
       WHERE id = $1`,
      [config.id, err instanceof Error ? err.message : String(err)],
    ).catch(() => undefined);
  }
}

/** 扫描到期的漂移配置（schedule_cron 非空且启用） */
export async function tickDrift(): Promise<void> {
  const due = await queryDb<DriftScheduleRow>(
    `SELECT id, model_id, output_code, window_days, timezone, schedule_cron, next_run_at
       FROM mechanism_drift_configs
      WHERE enabled = TRUE
        AND schedule_cron IS NOT NULL AND schedule_cron <> ''
        AND (next_run_at IS NULL OR next_run_at <= NOW())
      ORDER BY next_run_at ASC NULLS FIRST
      LIMIT 20`,
  );
  for (const row of due.rows) {
    await runDriftOne(row);
  }
}

// ========== 质量反馈批量锚定（复用同一 tick） ==========

/** 反馈锚定间隔（毫秒），可用 QUALITY_FEEDBACK_ANCHOR_INTERVAL_MS 覆盖；最小 5s */
export const FEEDBACK_ANCHOR_INTERVAL_MS = 60_000;
/** 单租户单批锚定上限 */
const FEEDBACK_ANCHOR_BATCH = 200;

let lastFeedbackAnchorAt = 0;

function feedbackAnchorInterval(): number {
  const raw = Number(process.env.QUALITY_FEEDBACK_ANCHOR_INTERVAL_MS ?? '');
  if (Number.isFinite(raw) && raw >= 5_000) return Math.trunc(raw);
  return FEEDBACK_ANCHOR_INTERVAL_MS;
}

/**
 * 按租户批量锚定未锚定的反馈。
 * 间隔由 env 控制；失败逐租户隔离并写一条 error 审计留痕，不影响调度主循环。
 */
export async function tickQualityFeedbackAnchors(now = Date.now()): Promise<{
  tenants: number;
  anchored: number;
  failed: number;
}> {
  if (process.env.QUALITY_FEEDBACK_ANCHOR_DISABLED === '1') {
    return { tenants: 0, anchored: 0, failed: 0 };
  }
  const interval = feedbackAnchorInterval();
  if (lastFeedbackAnchorAt > 0 && now - lastFeedbackAnchorAt < interval) {
    return { tenants: 0, anchored: 0, failed: 0 };
  }
  lastFeedbackAnchorAt = now;

  const { rows } = await queryDb<{ tenant_id: string }>(
    `SELECT DISTINCT tenant_id FROM kernel_feedback
      WHERE anchored_at IS NULL
      LIMIT 20`,
  );
  if (rows.length === 0) return { tenants: 0, anchored: 0, failed: 0 };

  const batchRaw = Number(process.env.QUALITY_FEEDBACK_ANCHOR_BATCH ?? '');
  const limit = Number.isFinite(batchRaw) && batchRaw > 0 ? Math.trunc(batchRaw) : FEEDBACK_ANCHOR_BATCH;
  const { anchorPendingFeedback } = await import('@/kernel/quality');
  let anchored = 0;
  let failed = 0;

  for (const row of rows) {
    try {
      const result = await anchorPendingFeedback({
        tenantId: row.tenant_id,
        limit,
        actorId: 'system:scheduler',
      });
      anchored += result.anchored;
    } catch (err) {
      failed += 1;
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[scheduler] feedback anchor failed (tenant=${row.tenant_id}):`, message);
      try {
        const { createAuditApi } = await import('@/kernel/audit');
        await createAuditApi({ scenarioKey: 'kernel.quality', tenantId: row.tenant_id }).append({
          category: 'error',
          action: 'data.feedback_anchor_failed',
          actor: { id: 'system:scheduler', role: 'admin' },
          resourceType: 'kernel_feedback',
          result: 'failure',
          payload: { error: message.slice(0, 300), batch_limit: limit },
        });
      } catch (auditErr) {
        console.warn(
          '[scheduler] feedback anchor failure audit failed:',
          auditErr instanceof Error ? auditErr.message : String(auditErr),
        );
      }
    }
  }
  return { tenants: rows.length, anchored, failed };
}

/**
 * 回收中断/排队的大导出 job：每轮只推进少量分片，避免阻塞调度 tick。
 * 正常情况下创建 job 时会后台自动推进；这里兜底进程重启/租约过期。
 */
export async function tickQualityExportJobs(limit = 3): Promise<{ picked: number; advanced: number }> {
  if (process.env.QUALITY_EXPORT_JOB_RECOVERY_DISABLED === '1') {
    return { picked: 0, advanced: 0 };
  }
  const { processQualityExportJobs } = await import('@/kernel/quality');
  return processQualityExportJobs(limit);
}

/** 单轮扫描（工作流调度 + 漂移调度，整体跨实例互斥） */
export async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const { acquired, reclaimed } = await withTickLock(async () => {
      await ensureFileCapabilities();
      const due = await queryDb<ScheduleRow>(
        `SELECT * FROM workflow_schedules
         WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= NOW()
         ORDER BY next_run_at ASC
         LIMIT 20`,
      );
      for (const row of due.rows) {
        await runOne(row);
      }
      try {
        // 漂移调度失败与工作流调度互相隔离
        await tickDrift();
      } catch (err) {
        console.error('[scheduler] drift tick failed:', err);
      }
      try {
        // 治理层：审批超时扫描（队列 + deadline 兜底，两条路径都经 CAS 收敛）。
        // 动态引入：场景包异常不应拖垮调度器启动，与 instrumentation 的加载策略保持一致。
        const [{ ensureKernelBooted }, { sweepApprovals }] = await Promise.all([
          import('@/scenarios/bootstrap'),
          import('@/shapes/e-human-gate'),
        ]);
        await ensureKernelBooted();
        const swept = await sweepApprovals();
        if (swept.decided > 0 || swept.escalated > 0 || swept.errors.length > 0) {
          console.log('[scheduler] approval sweep:', JSON.stringify(swept));
        }
      } catch (err) {
        console.error('[scheduler] approval sweep failed:', err);
      }
      try {
        // 通知外发：发送各租户到期投递（失败按退避重试，超限进死信）
        const { dispatchDueTenants } = await import('@/kernel/notify');
        const summaries = await dispatchDueTenants(20);
        const claimed = summaries.reduce((sum, item) => sum + item.claimed, 0);
        if (claimed > 0) {
          console.log(
            '[scheduler] notification dispatch:',
            JSON.stringify({ tenants: summaries.length, claimed }),
          );
        }
      } catch (err) {
        console.error('[scheduler] notification dispatch failed:', err);
      }
      try {
        // 质量闭环：未锚定反馈按租户批量落锚（失败留痕，不影响工作流/漂移调度）
        const anchored = await tickQualityFeedbackAnchors();
        if (anchored.anchored > 0 || anchored.failed > 0) {
          console.log('[scheduler] feedback anchor:', JSON.stringify(anchored));
        }
      } catch (err) {
        console.error('[scheduler] feedback anchor tick failed:', err);
      }
      try {
        // 质量闭环：回收中断/排队的大导出 job（每轮只推进少量分片）
        const advanced = await tickQualityExportJobs();
        if (advanced.picked > 0) {
          console.log('[scheduler] quality export jobs:', JSON.stringify(advanced));
        }
      } catch (err) {
        console.error('[scheduler] quality export recovery failed:', err);
      }
      try {
        // 通用对账：到期任务按 next_run_at CAS 推进，单任务失败隔离
        const reconcile = await import('@/kernel/reconcile');
        const reconciled = await reconcile.tickReconcile();
        if (reconciled.ran > 0 || reconciled.failed > 0) {
          console.log('[scheduler] reconcile tick:', JSON.stringify(reconciled));
        }
      } catch (err) {
        console.error('[scheduler] reconcile tick failed:', err);
      }
      try {
        // 保留策略自动归档：按配置间隔节流，按租户隔离失败并写审计/指标。
        // 关闭开关（KERNEL_RETENTION_DISABLED=1）时内部直接返回，不产生任何查询。
        const retention = await import('@/kernel/retention/scheduler');
        const summary = await retention.tickRetention();
        if (summary.skipped === null && summary.tenants > 0) {
          console.log(
            '[scheduler] retention tick:',
            JSON.stringify({
              tenants: summary.tenants,
              succeeded: summary.succeeded,
              failed: summary.failed,
              archived: summary.archived,
              deleted: summary.deleted,
            }),
          );
        }
      } catch (err) {
        console.error('[scheduler] retention tick failed:', err);
      }
    });
    if (!acquired) {
      // 另一个实例正在执行本轮：静默跳过，不重试、不告警（避免多实例重复告警）
      console.debug('[scheduler] tick skipped: advisory lock held by another instance');
    } else if (reclaimed) {
      // 回收动作已在 reclaimStaleTickLock 内打 warn；这里再记录一次业务侧告警，便于日志检索
      console.warn('[scheduler] tick resumed after reclaiming a stale lock holder');
    }
  } catch (err) {
    // 锁获取失败或扫描异常：记录后继续下一轮，不阻塞主循环
    console.error('[scheduler] tick failed:', err);
  } finally {
    ticking = false;
  }
}

/** 手动"立即执行"（不影响 next_run_at） */
export async function runScheduleNow(scheduleId: string): Promise<{
  runId: string;
  status: string;
  errorMessage?: string;
}> {
  const res = await queryDb<ScheduleRow>(
    `SELECT * FROM workflow_schedules WHERE id = $1`,
    [scheduleId],
  );
  if (res.rows.length === 0) throw new Error('调度不存在');
  const schedule = res.rows[0];

  if (schedule.overlap_policy === 'skip' && (await hasRunningRun(schedule.workflow_id))) {
    throw new Error('该工作流仍有运行中的实例，已跳过本次触发');
  }

  const wfRes = await queryDb<{ graph_json: GraphData }>(
    `SELECT graph_json FROM workflows WHERE id = $1`,
    [schedule.workflow_id],
  );
  if (wfRes.rows.length === 0) throw new Error('工作流不存在');
  const graph = wfRes.rows[0].graph_json;
  if (!graph || !Array.isArray(graph.nodes) || graph.nodes.length === 0) {
    throw new Error('工作流为空，无法执行');
  }

  const actor = await actorFromUser(schedule.created_by, {
    id: 'system:scheduler',
    role: 'member',
  });
  const result = await runCanvasWorkflow({
    workflowId: schedule.workflow_id,
    graph,
    triggerInput: (schedule.input_json ?? {}) as Record<string, unknown>,
    actor,
    detached: true,
  });
  const runId = result.runId ?? '';
  const failed = !result.ok || result.status === 'failed';

  await queryDb(
    `UPDATE workflow_schedules
     SET last_run_at = NOW(), last_run_id = $2, last_status = $3, last_error = $4, updated_at = NOW()
     WHERE id = $1`,
    [
      schedule.id,
      runId,
      failed ? 'failed' : 'success',
      failed ? (result.errorMessage ?? '画布导出或内核启动失败') : null,
    ],
  );

  return {
    runId,
    status: failed ? 'failed' : 'running',
    errorMessage: failed ? (result.errorMessage ?? '画布导出或内核启动失败') : undefined,
  };
}

/** 启动调度循环（进程内单例，重复调用无副作用） */
export function initScheduler(): void {
  const g = globalThis as { __wfSchedulerStarted?: boolean };
  if (g.__wfSchedulerStarted) return;
  g.__wfSchedulerStarted = true;

  const run = () => {
    tick().catch((err) => console.error('[scheduler] tick failed:', err));
  };

  // 启动后延迟 5s 执行首轮，避免与冷启动抢资源
  setTimeout(run, 5_000);
  const timer = setInterval(run, SCHEDULER_TICK_MS);
  // 不阻止进程退出
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`[scheduler] started (tick=${SCHEDULER_TICK_MS / 1000}s)`);
}
