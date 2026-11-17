import { apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { listDriftAlerts } from '@/lib/mechanism-drift';

// GET /api/v1/mechanism-models/:id/drift/alerts?status=open
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const result = await listDriftAlerts(id, {
      status: searchParams.get('status') || undefined,
      page: Number(searchParams.get('page') || 1),
      pageSize: Number(searchParams.get('page_size') || 20),
    });
    return apiSuccess(result);
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/alerts GET');
  }
}
