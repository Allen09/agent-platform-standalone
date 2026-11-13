import { randomUUID } from 'crypto';
import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { validateCron, computeNextRun, previewNextRuns, type ScheduleRow } from '@/lib/scheduler';
import { registerFileCapabilities } from '@/lib/file-runtime';

export const runtime = 'nodejs';

function serialize(s: ScheduleRow) {
  return {
    id: s.id,
    workflow_id: s.workflow_id,
    name: s.name,
    cron_expr: s.cron_expr,
    timezone: s.timezone,
    input: s.input_json ?? {},
    enabled: s.enabled,
    overlap_policy: s.overlap_policy,
    last_run_at: s.last_run_at ? new Date(s.last_run_at).toISOString() : null,
    last_run_id: s.last_run_id,
    last_status: s.last_status,
    last_error: s.last_error,
    next_run_at: s.next_run_at ? new Date(s.next_run_at).toISOString() : null,
    created_by: s.created_by,
    created_at: s.created_at ? new Date(s.created_at).toISOString() : null,
    updated_at: s.updated_at ? new Date(s.updated_at).toISOString() : null,
  };
}

// GET /api/v1/workflows/:id/schedules - 列出该工作流的定时任务
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  registerFileCapabilities();
  try {
    const { id } = await params;
    const res = await queryDb<ScheduleRow>(
      `SELECT * FROM workflow_schedules WHERE workflow_id = $1 ORDER BY created_at ASC`,
      [id],
    );
    const items = res.rows.map((s) => ({
      ...serialize(s),
      next_runs: s.enabled ? previewNextRuns(s.cron_expr, s.timezone, 3).map((d) => d.toISOString()) : [],
    }));
    return apiSuccess(items);
  } catch (err) {
    console.error('[workflows/:id/schedules GET] error:', err);
    return apiError('获取定时任务失败', 1, 500);
  }
}

// POST /api/v1/workflows/:id/schedules - 新建定时任务
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  registerFileCapabilities();
  try {
    const { id } = await params;
    const user = await getCurrentUser(request);
    if (!user) return apiError('未登录', 401, 401);

    const body = await request.json().catch(() => ({}));
    const cronExpr = String(body.cron_expr ?? '').trim();
    const timezone = String(body.timezone ?? 'Asia/Shanghai').trim() || 'Asia/Shanghai';
    const name = body.name ? String(body.name).trim() : null;
    const enabled = body.enabled !== false;
    const overlapPolicy = body.overlap_policy === 'allow' ? 'allow' : 'skip';
    const input = (body.input ?? {}) as Record<string, unknown>;

    if (!cronExpr) return apiError('cron 表达式不能为空', 1, 400);
    const cronError = validateCron(cronExpr, timezone);
    if (cronError) return apiError(`cron 表达式无效：${cronError}`, 1, 400);

    const wfRes = await queryDb(`SELECT id FROM workflows WHERE id = $1`, [id]);
    if (wfRes.rows.length === 0) return apiError('工作流不存在', 404, 404);

    const nextRun = computeNextRun(cronExpr, timezone);
    const scheduleId = `sch_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

    await queryDb(
      `INSERT INTO workflow_schedules
         (id, workflow_id, name, cron_expr, timezone, input_json, enabled, overlap_policy, next_run_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)`,
      [
        scheduleId,
        id,
        name,
        cronExpr,
        timezone,
        JSON.stringify(input ?? {}),
        enabled,
        overlapPolicy,
        enabled ? nextRun : null,
        user.id,
      ],
    );

    await recordAudit({
      action: AUDIT.WORKFLOW_SCHEDULE_CREATE,
      actor: { id: user.id, email: user.email, role: user.role },
      request,
      resourceType: 'workflow_schedule',
      resourceId: scheduleId,
      result: 'success',
      detail: { workflow_id: id, cron_expr: cronExpr, timezone, enabled },
    });

    const created = await queryDb<ScheduleRow>(
      `SELECT * FROM workflow_schedules WHERE id = $1`,
      [scheduleId],
    );
    return apiSuccess(serialize(created.rows[0]), '定时任务已创建');
  } catch (err) {
    console.error('[workflows/:id/schedules POST] error:', err);
    return apiError('创建定时任务失败', 1, 500);
  }
}
