import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { createBinding, listBindings } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id/bindings
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    return apiSuccess(await listBindings(id));
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/bindings GET');
  }
}

// POST /api/v1/mechanism-models/:id/bindings - 版本级绑定产线
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json()) as {
      line_id?: string;
      version_id?: string | null;
      role?: string;
      effective_from?: string;
      effective_to?: string;
    };
    if (!body?.line_id) return apiError('line_id 不能为空');
    const binding = await createBinding(id, { ...body, line_id: body.line_id }, user);
    return apiSuccess(binding, '绑定成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/bindings POST');
  }
}
