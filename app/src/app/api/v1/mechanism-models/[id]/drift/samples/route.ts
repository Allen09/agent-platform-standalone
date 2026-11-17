import { apiError, apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { captureFromInvocation, insertDriftSamples, listDriftSamples } from '@/lib/mechanism-drift';

// GET /api/v1/mechanism-models/:id/drift/samples
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const versionRaw = searchParams.get('version');
    const result = await listDriftSamples(id, {
      output_code: searchParams.get('output_code') || undefined,
      version: versionRaw ? Number(versionRaw) : undefined,
      line_id: searchParams.get('line_id') || undefined,
      from: searchParams.get('from') || undefined,
      to: searchParams.get('to') || undefined,
      page: Number(searchParams.get('page') || 1),
      pageSize: Number(searchParams.get('page_size') || 50),
    });
    return apiSuccess(result);
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/samples GET');
  }
}

// POST /api/v1/mechanism-models/:id/drift/samples
// 手工录入：{ output_code, actual_value, predicted_value, version, line_id, observed_at }
// 批量：{ samples: [...] }
// 调用回填：{ invocation_id, actual: { output_code: actual_value } }
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError('请求体非法');

    if (typeof body.invocation_id === 'string' && body.invocation_id) {
      const actual = body.actual;
      if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
        return apiError('调用回填必须提供 actual 对象', 1, 400);
      }
      const normalized: Record<string, number> = {};
      for (const [code, value] of Object.entries(actual as Record<string, unknown>)) {
        const n = Number(value);
        if (!Number.isFinite(n)) return apiError(`实际值 ${code} 不是有效数字`, 1, 400);
        normalized[code] = n;
      }
      const inserted = await captureFromInvocation(
        id,
        body.invocation_id,
        normalized,
        typeof body.source === 'string' ? body.source : 'invocation',
        user.id,
      );
      await recordAudit({
        action: AUDIT.MECHANISM_DRIFT_SAMPLE,
        actor: user,
        request,
        resourceType: 'mechanism_model',
        resourceId: id,
        detail: { source: body.source ?? 'invocation', count: inserted.length, invocation_id: body.invocation_id },
      });
      return apiSuccess({ inserted }, '调用回填完成');
    }

    const rawSamples = Array.isArray(body.samples) ? body.samples : [body];
    if (rawSamples.length === 0) return apiError('未提供样本', 1, 400);
    if (rawSamples.length > 500) return apiError('单次最多录入 500 条样本', 1, 400);
    const samples = [];
    for (const [idx, item] of rawSamples.entries()) {
      const row = item as Record<string, unknown>;
      const outputCode = String(row.output_code ?? '').trim();
      const actual = Number(row.actual_value);
      const predicted = Number(row.predicted_value);
      if (!outputCode) return apiError(`第 ${idx + 1} 条缺少 output_code`, 1, 400);
      if (!Number.isFinite(actual) || !Number.isFinite(predicted)) {
        return apiError(`第 ${idx + 1} 条 actual_value/predicted_value 必须是数字`, 1, 400);
      }
      samples.push({
        output_code: outputCode,
        actual_value: actual,
        predicted_value: predicted,
        version: row.version === null || row.version === undefined ? null : Number(row.version),
        version_id: (row.version_id as string | null) ?? null,
        line_id: (row.line_id as string | null) ?? null,
        invocation_id: (row.invocation_id as string | null) ?? null,
        observed_at: (row.observed_at as string | null) ?? null,
        source: typeof row.source === 'string' ? row.source : 'manual',
      });
    }
    const inserted = await insertDriftSamples(id, samples, user.id);
    await recordAudit({
      action: AUDIT.MECHANISM_DRIFT_SAMPLE,
      actor: user,
      request,
      resourceType: 'mechanism_model',
      resourceId: id,
      detail: { source: 'manual', count: inserted.length },
    });
    return apiSuccess({ inserted }, '样本已录入');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/drift/samples POST');
  }
}
