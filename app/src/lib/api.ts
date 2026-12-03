import type { ApiResponse, PaginatedResponse } from '@/lib/types';

/** 响应无法按接口契约解析时抛出，message 始终带 HTTP 状态码与可读原因 */
export class ApiHttpError extends Error {
  readonly status: number;

  constructor(status: number, reason: string) {
    super(`HTTP ${status}：${reason}`);
    this.name = 'ApiHttpError';
    this.status = status;
  }
}

/**
 * 安全解析接口响应。
 * - 正常 JSON 对象（含数字 code）→ 返回数据并附带 httpStatus；
 * - 空响应体 / 非 JSON（网关 HTML 错误页、纯文本等）→ 抛 ApiHttpError，
 *   避免把 `Unexpected end of JSON input` 这类原始解析错误暴露给页面。
 */
export async function parseApiResponse<T>(res: Response): Promise<ApiResponse<T>> {
  const status = res.status;
  const raw = await res.text().catch(() => '');
  const text = raw.trim();

  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object' && typeof (parsed as ApiResponse<T>).code === 'number') {
    return { ...(parsed as ApiResponse<T>), httpStatus: status };
  }

  if (!text) {
    throw new ApiHttpError(status, '接口返回空响应');
  }
  const preview = text.startsWith('<') ? 'HTML 错误页' : text.slice(0, 120);
  throw new ApiHttpError(status, `接口返回非 JSON 响应（${preview}）`);
}

export async function apiFetch<T>(
  path: string,
  options?: RequestInit
): Promise<ApiResponse<T>> {
  const res = await fetch(`/api/v1${path}`, {
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...options?.headers,
    },
    ...options,
  });
  // 会话过期 → 跳登录
  if (res.status === 401) {
    if (typeof window !== 'undefined') {
      window.location.href = '/login';
    }
  }
  return parseApiResponse<T>(res);
}

export async function apiGet<T>(path: string, params?: Record<string, unknown>) {
  const query = params
    ? '?' +
      new URLSearchParams(
        Object.fromEntries(
          Object.entries(params)
            .filter(([, v]) => v !== undefined && v !== null && v !== '')
            .map(([k, v]) => [k, String(v)])
        )
      ).toString()
    : '';
  return apiFetch<T>(path + query, { method: 'GET' });
}

export async function apiPost<T>(path: string, body?: unknown) {
  return apiFetch<T>(path, {
    method: 'POST',
    body: body ? JSON.stringify(body) : undefined,
  });
}

export async function apiPut<T>(path: string, body?: unknown) {
  return apiFetch<T>(path, {
    method: 'PUT',
    body: body ? JSON.stringify(body) : undefined,
  });
}

export async function apiDelete<T>(path: string) {
  return apiFetch<T>(path, { method: 'DELETE' });
}

export type { PaginatedResponse };
