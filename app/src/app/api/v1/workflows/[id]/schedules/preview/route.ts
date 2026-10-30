import { apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { validateCron, previewNextRuns } from '@/lib/scheduler';

export const runtime = 'nodejs';

// POST /api/v1/workflows/:id/schedules/preview
// 校验 cron 并返回未来 5 次触发时间，供前端表单实时预览
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    await params;
    const user = await getCurrentUser(request);
    if (!user) return apiError('未登录', 401, 401);

    const body = await request.json().catch(() => ({}));
    const cronExpr = String(body.cron_expr ?? '').trim();
    const timezone = String(body.timezone ?? 'Asia/Shanghai').trim() || 'Asia/Shanghai';

    if (!cronExpr) return apiError('cron 表达式不能为空', 1, 400);

    const error = validateCron(cronExpr, timezone);
    if (error) {
      return apiSuccess({ ok: false, error, next_runs: [] as string[] });
    }

    const runs = previewNextRuns(cronExpr, timezone, 5).map((d) => d.toISOString());
    return apiSuccess({ ok: true, error: null, next_runs: runs });
  } catch (err) {
    console.error('[schedules/preview POST] error:', err);
    return apiError('校验失败', 1, 500);
  }
}
