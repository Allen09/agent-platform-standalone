import { apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { listProcesses } from '@/lib/mechanism';

// GET /api/v1/steel/processes - 钢铁工序字典
export async function GET(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    return apiSuccess(await listProcesses());
  } catch (e) {
    return faultResponse(e, 'steel/processes GET');
  }
}
