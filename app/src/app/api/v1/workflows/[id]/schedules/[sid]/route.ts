import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import { validateCron, computeNextRun, type ScheduleRow } from '@/lib/scheduler';
import { registerFileCapabilities } from '@/lib/file-runtime';

export const runtime = 'nodejs';

// PATCH /api/v1/workflows/:id/schedules/:sid - 修改 / 启停
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string; sid: string }> },
) {
  registerFileCapabilities();
  try {
    const { id, sid } = await params;
    const user = await getCurrentUser(request);
    if (!user) return apiError('未登录', 401, 401);

    const cur = await queryDb<ScheduleRow>(
      `SELECT * FROM workflow_schedules WHERE id = $1 AND workflow_id = $2`,
      [sid, id],
    );
    if (cur.rows.length === 0) return apiError('定时任务不存在', 404, 404);
    const current = cur.rows[0];

    const body = await request.json().catch(() => ({}));

    const cronExpr =
      body.cron_expr !== undefined ? String(body.cron_expr).trim() : current.cron_expr;
    const timezone =
      body.timezone !== undefined
        ? String(body.timezone).trim() || 'Asia/Shanghai'
        : current.timezone;
    const name = body.name !== undefined ? (body.name ? String(body.name).trim() : null) : current.name;
    const enabled = body.enabled !== undefined ? Boolean(body.enabled) : current.enabled;
    const overlapPolicy =
      body.overlap_policy !== undefined
        ? body.overlap_policy === 'allow'
          ? 'allow'
          : 'skip'
        : current.overlap_policy;
    const input =
      body.input !== undefined
        ? (body.input as Record<string, unknown>)
        : (current.input_json ?? {});

    const cronChanged = cronExpr !== current.cron_expr || timezone !== current.timezone;
    if (cronChanged || body.cron_expr !== undefined) {
      const cronError = validateCron(cronExpr, timezone);
      if (cronError) return apiError(`cron 表达式无效：${cronError}`, 1, 400);
    }

    // 启用或 cron/时区变化时重算 next_run_at；停用则清空
    let nextRun: Date | null = current.next_run_at;
    if (!enabled) nextRun = null;
    else if (cronChanged || !current.next_run_at) nextRun = computeNextRun(cronExpr, timezone);

    const res = await queryDb<ScheduleRow>(
      `UPDATE workflow_schedules
       SET name = $2, cron_expr = $3, timezone = $4, input_json = $5::jsonb,
           enabled = $6, overlap_policy = $7, next_run_at = $8,
           last_status = NULL, last_error = NULL, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        sid,
        name,
        cronExpr,
        timezone,
        JSON.stringify(input ?? {}),
        enabled,
        overlapPolicy,
        nextRun,
      ],
    );

    await recordAudit({
      action: AUDIT.WORKFLOW_SCHEDULE_UPDATE,
      actor: { id: user.id, email: user.email, role: user.role },
      request,
      resourceType: 'workflow_schedule',
      resourceId: sid,
      result: 'success',
      detail: { workflow_id: id, enabled, cron_expr: cronExpr, timezone },
    });

    const s = res.rows[0];
    return apiSuccess(
      {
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
      },
      '已更新',
    );
  } catch (err) {
    console.error('[workflows/:id/schedules/:sid PATCH] error:', err);
    return apiError('更新定时任务失败', 1, 500);
  }
}

// DELETE /api/v1/workflows/:id/schedules/:sid - 删除
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string; sid: string }> },
) {
  try {
    const { id, sid } = await params;
    const user = await getCurrentUser(request);
    if (!user) return apiError('未登录', 401, 401);

    const res = await queryDb(
      `DELETE FROM workflow_schedules WHERE id = $1 AND workflow_id = $2`,
      [sid, id],
    );
    if (res.rowCount === 0) return apiError('定时任务不存在', 404, 404);

    await recordAudit({
      action: AUDIT.WORKFLOW_SCHEDULE_DELETE,
      actor: { id: user.id, email: user.email, role: user.role },
      request,
      resourceType: 'workflow_schedule',
      resourceId: sid,
      result: 'success',
      detail: { workflow_id: id },
    });

    return apiSuccess({ id: sid }, '已删除');
  } catch (err) {
    console.error('[workflows/:id/schedules/:sid DELETE] error:', err);
    return apiError('删除定时任务失败', 1, 500);
  }
}
