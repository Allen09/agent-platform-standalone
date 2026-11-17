/**
 * 机理模型 API 公共辅助：登录校验、异常转换、分页参数。
 */
import { getCurrentUser, type AuthUser } from '@/lib/auth';
import { apiError } from '@/lib/db';
import { MechanismError } from '@/lib/mechanism';

export async function authGuard(request: Request): Promise<AuthUser | Response> {
  const user = await getCurrentUser(request);
  if (!user) return apiError('未登录或登录已过期', 401, 401);
  return user;
}

/** 写操作要求 member 及以上；viewer 只读 */
export function ensureCanWrite(user: AuthUser): Response | null {
  if (user.role === 'admin' || user.role === 'member') return null;
  return apiError('当前角色无写入权限（需要 member 及以上）', 403, 403);
}

function structuredErrorStatus(e: unknown): number | null {
  if (e && typeof e === 'object' && 'status' in e) {
    const status = (e as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status <= 599) return status;
  }
  return null;
}

export function faultResponse(e: unknown, scope: string): Response {
  if (e instanceof MechanismError) {
    return Response.json(
      { code: 1, msg: e.message, data: e.issues ? { issues: e.issues } : null },
      { status: e.status },
    );
  }
  const status = structuredErrorStatus(e);
  if (status !== null) {
    // 数据源 / runtime 适配层的可读错误（含明确错误码，不外泄密钥）
    const errorCode = (e as { code?: unknown }).code;
    return Response.json(
      {
        code: 1,
        msg: e instanceof Error ? e.message : String(e),
        data: errorCode ? { error_code: String(errorCode) } : null,
      },
      { status },
    );
  }
  console.error(`[${scope}] error:`, e);
  const message = e instanceof Error ? e.message : '未知错误';
  if (message.includes('Missing database table')) {
    return apiError(message, 1, 500);
  }
  return apiError(`操作失败：${message}`, 1, 500);
}

export function getPageParams(searchParams: URLSearchParams): { page: number; pageSize: number } {
  return {
    page: Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1),
    pageSize: Math.min(100, Math.max(1, parseInt(searchParams.get('page_size') || '20', 10) || 20)),
  };
}
