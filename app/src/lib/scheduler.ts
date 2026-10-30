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
import { queryDb } from '@/lib/db';
import { CronExpressionParser } from 'cron-parser';
import { startWorkflowRun, type GraphData } from '@/app/api/v1/workflows/engine';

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

/** 校验 cron 表达式，合法返回 null，非法返回错误描述 */
export function validateCron(cronExpr: string, timezone: string): string | null {
  try {
    CronExpressionParser.parse(cronExpr, { tz: timezone });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'cron 表达式无效';
  }
}

/** 计算 from 之后的下一个触发时间；cron 非法返回 null */
export function computeNextRun(
  cronExpr: string,
  timezone: string,
  from: Date = new Date(),
): Date | null {
  try {
    const expr = CronExpressionParser.parse(cronExpr, { currentDate: from, tz: timezone });
    return expr.next().toDate();
  } catch {
    return null;
  }
}

/** 预演未来 n 次触发时间（供前端预览） */
export function previewNextRuns(
  cronExpr: string,
  timezone: string,
  count = 3,
  from: Date = new Date(),
): Date[] {
  try {
    const expr = CronExpressionParser.parse(cronExpr, { currentDate: from, tz: timezone });
    const out: Date[] = [];
    for (let i = 0; i < count; i += 1) out.push(expr.next().toDate());
    return out;
  } catch {
    return [];
  }
}

async function hasRunningRun(workflowId: string): Promise<boolean> {
  const res = await queryDb(
    `SELECT 1 FROM workflow_runs WHERE workflow_id = $1 AND status = 'running' LIMIT 1`,
    [workflowId],
  );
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

  const result = await startWorkflowRun(
    schedule.workflow_id,
    graph,
    (schedule.input_json ?? {}) as Record<string, unknown>,
    { actorUserId: schedule.created_by },
  );

  // 标记触发来源，便于运行列表筛选
  await queryDb(`UPDATE workflow_runs SET trigger_source = $2 WHERE id = $1`, [
    result.runId,
    `schedule:${schedule.id}`,
  ]);

  await queryDb(
    `UPDATE workflow_schedules
     SET last_run_at = NOW(), last_run_id = $2, last_status = $3, last_error = $4, updated_at = NOW()
     WHERE id = $1`,
    [
      schedule.id,
      result.runId,
      result.status === 'failed' ? 'failed' : 'success',
      result.status === 'failed' ? result.errorMessage ?? null : null,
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

  // CAS 领取：仅当 next_run_at 仍是我们读到的旧值时才推进，避免重复触发
  const claim = await queryDb(
    `UPDATE workflow_schedules
     SET next_run_at = $2, updated_at = NOW()
     WHERE id = $1 AND next_run_at IS NOT DISTINCT FROM $3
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

let ticking = false;

/** 单轮扫描 */
export async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const due = await queryDb<ScheduleRow>(
      `SELECT * FROM workflow_schedules
       WHERE enabled = TRUE AND next_run_at IS NOT NULL AND next_run_at <= NOW()
       ORDER BY next_run_at ASC
       LIMIT 20`,
    );
    for (const row of due.rows) {
      await runOne(row);
    }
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

  const result = await startWorkflowRun(
    schedule.workflow_id,
    graph,
    (schedule.input_json ?? {}) as Record<string, unknown>,
    { actorUserId: schedule.created_by },
  );
  await queryDb(`UPDATE workflow_runs SET trigger_source = $2 WHERE id = $1`, [
    result.runId,
    `schedule:${schedule.id}`,
  ]);
  await queryDb(
    `UPDATE workflow_schedules
     SET last_run_at = NOW(), last_run_id = $2, last_status = $3, last_error = $4, updated_at = NOW()
     WHERE id = $1`,
    [
      schedule.id,
      result.runId,
      result.status === 'failed' ? 'failed' : 'success',
      result.status === 'failed' ? result.errorMessage ?? null : null,
    ],
  );

  return { runId: result.runId, status: result.status, errorMessage: result.errorMessage };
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
