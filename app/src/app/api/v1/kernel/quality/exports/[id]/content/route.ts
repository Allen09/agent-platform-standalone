import { getCurrentUser } from '@/lib/auth';
import { apiError } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import {
  getQualityExport,
  getQualityExportJob,
  qualityExportContentStream,
  toErrorResponse,
} from '@/kernel';

export const runtime = 'nodejs';

/** GET /api/v1/kernel/quality/exports/{id}/content — 流式下载最终 JSONL（header + 分片） */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以下载导出内容', 403, 403);

  const { id } = await params;
  const tenantId = tenantOf(actor);
  try {
    const job = await getQualityExportJob(tenantId, id);
    if (job) {
      if (job.status !== 'completed') {
        return apiError(`导出尚未完成：${job.status}`, 1, 409, {
          status: job.status,
          progress: job.progress,
          processed_rows: job.processed_rows,
          total_rows: job.total_rows,
        });
      }
    } else if (!(await getQualityExport(tenantId, id))) {
      return apiError('导出记录不存在', 404, 404);
    }

    const iterator = qualityExportContentStream(tenantId, id);
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const next = await iterator.next();
          if (next.done) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(next.value));
        } catch (err) {
          controller.error(err);
        }
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="${id}.jsonl"`,
        'cache-control': 'no-store',
      },
    });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  }
}
