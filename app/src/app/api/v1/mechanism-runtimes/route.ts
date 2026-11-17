import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { createRuntime, listRuntimes } from '@/lib/mechanism';

// GET /api/v1/mechanism-runtimes
export async function GET(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    return apiSuccess(await listRuntimes());
  } catch (e) {
    return faultResponse(e, 'mechanism-runtimes GET');
  }
}

// POST /api/v1/mechanism-runtimes - 登记外部计算服务（密钥只存 auth_ref）
export async function POST(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const body = (await request.json()) as Record<string, unknown>;
    if (!body || typeof body !== 'object') return apiError('请求体非法');
    if ('api_key' in body || 'secret' in body || 'password' in body) {
      return apiError('禁止直接提交明文密钥，请使用 auth_ref 引用环境变量/密钥服务');
    }
    return apiSuccess(await createRuntime(body, user), '登记成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-runtimes POST');
  }
}
