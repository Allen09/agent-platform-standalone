import { apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { getGrayMetrics } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id/gray-metrics
// 查询参数：days / line_id / baseline_version / gray_version / threshold_percent
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const num = (key: string): number | null => {
      const raw = searchParams.get(key);
      if (raw === null || raw === '') return null;
      const value = Number(raw);
      return Number.isFinite(value) ? value : null;
    };
    return apiSuccess(
      await getGrayMetrics(id, {
        days: num('days') ?? undefined,
        lineId: searchParams.get('line_id') || null,
        baselineVersion: num('baseline_version'),
        grayVersion: num('gray_version'),
        thresholdPercent: num('threshold_percent') ?? undefined,
      }),
    );
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/gray-metrics GET');
  }
}
