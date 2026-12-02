import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import {
  getQualityExport,
  getQualityExportJob,
  listQualityExportShards,
  toErrorResponse,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/exports/{id} — 导出结果或分片 job 进度 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以查看导出进度', 403, 403);

  const { id } = await params;
  const tenantId = tenantOf(actor);
  try {
    const job = await getQualityExportJob(tenantId, id);
    if (job) {
      return apiSuccess({
        mode: 'async',
        job,
        shards: await listQualityExportShards(tenantId, id),
      });
    }
    const record = await getQualityExport(tenantId, id);
    if (record) return apiSuccess({ mode: 'sync', record });
    return apiError('导出记录不存在', 404, 404);
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
