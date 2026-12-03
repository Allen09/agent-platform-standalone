import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { requireQualityAccess } from '@/lib/quality-access';
import { cancelQualityExportJob, toErrorResponse } from '@/kernel';

export const runtime = 'nodejs';

/** POST /api/v1/kernel/quality/exports/{id}/cancel — 中断分片 job（已生成分片保留，可续传） */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  const denied = await requireQualityAccess(actor, request);
  if (denied) return denied;

  const { id } = await params;
  try {
    const job = await cancelQualityExportJob(tenantOf(actor), id);
    if (!job) return apiError('导出 job 不存在', 404, 404);
    return apiSuccess({ job });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
