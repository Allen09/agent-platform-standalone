import { apiSuccess } from '@/lib/db';
import { authGuard, faultResponse } from '@/lib/mechanism-http';
import { listLines } from '@/lib/mechanism';

// GET /api/v1/steel/lines - 产线字典（支持 process_code 过滤）
export async function GET(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { searchParams } = new URL(request.url);
    const processCode = searchParams.get('process_code') || undefined;
    return apiSuccess(await listLines(processCode));
  } catch (e) {
    return faultResponse(e, 'steel/lines GET');
  }
}
