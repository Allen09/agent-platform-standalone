import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { diffVersions } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id/versions/:versionId/diff?against=<versionId>
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string; versionId: string }> },
) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id, versionId } = await params;
    const against = new URL(request.url).searchParams.get('against');
    if (!against) return apiError('缺少 against 参数（对比版本 ID）');
    return apiSuccess(await diffVersions(id, versionId, against));
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions/:versionId/diff GET');
  }
}
