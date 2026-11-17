import { apiError, apiSuccess, paginatedResponse } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse, getPageParams } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { createModel, listModels, type CreateModelInput } from '@/lib/mechanism';

// GET /api/v1/mechanism-models - 机理模型列表
export async function GET(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { searchParams } = new URL(request.url);
    const { page, pageSize } = getPageParams(searchParams);
    const result = await listModels({
      processCode: searchParams.get('process_code') || undefined,
      lineId: searchParams.get('line_id') || undefined,
      mechanismType: searchParams.get('mechanism_type') || undefined,
      kind: searchParams.get('kind') || undefined,
      status: searchParams.get('status') || undefined,
      keyword: searchParams.get('keyword') || undefined,
      page,
      pageSize,
      sortBy: searchParams.get('sort_by') || undefined,
      sortOrder: searchParams.get('sort_order') === 'asc' ? 'asc' : 'desc',
    });
    return paginatedResponse(result.list, result.total, result.page, result.page_size);
  } catch (e) {
    return faultResponse(e, 'mechanism-models GET');
  }
}

// POST /api/v1/mechanism-models - 新建机理模型（同时创建统一资产与 v1 草稿）
export async function POST(request: Request) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const body = (await request.json()) as CreateModelInput;
    if (!body || typeof body !== 'object') return apiError('请求体非法');
    const created = await createModel(body, user);
    await recordAudit({
      action: AUDIT.MECHANISM_CREATE,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: created.id,
      detail: { code: created.code, name: created.name, process_code: created.process_code, kind: created.kind },
    });
    return apiSuccess(created, '创建成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models POST');
  }
}
