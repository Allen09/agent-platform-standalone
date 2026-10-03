import { queryDb, apiError, apiSuccess, fixNumericFields } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import type { ModelConfig } from '@/lib/types';

function maskKey(key: string): string {
  if (!key) return '';
  return `****${key.slice(-4)}`;
}

const MODEL_NUMERIC_FIELDS = [
  'input_price_per_million',
  'output_price_per_million',
  'today_cost',
  'connect_timeout',
  'read_timeout',
  'max_retries',
  'retry_interval',
  'today_calls',
];

function rowToModel(row: Record<string, unknown>): ModelConfig {
  const r = fixNumericFields(row, MODEL_NUMERIC_FIELDS);
  return {
    id: r.id as string,
    name: r.name as string,
    provider: r.provider as ModelConfig['provider'],
    model_name: r.model_name as string,
    api_base: r.api_base as string,
    api_key: r.api_key ? maskKey(r.api_key as string) : '',
    api_key_masked: true,
    connect_timeout: (r.connect_timeout as number) || 0,
    read_timeout: (r.read_timeout as number) || 0,
    max_retries: (r.max_retries as number) || 0,
    retry_interval: (r.retry_interval as number) || 0,
    backoff_algorithm: r.backoff_algorithm as ModelConfig['backoff_algorithm'],
    input_price_per_million: (r.input_price_per_million as number) || 0,
    output_price_per_million: (r.output_price_per_million as number) || 0,
    enabled: r.enabled as boolean,
    today_calls: (r.today_calls as number) || 0,
    today_cost: (r.today_cost as number) || 0,
    created_at: r.created_at ? new Date(r.created_at as string).toISOString() : '',
    updated_at: r.updated_at ? new Date(r.updated_at as string).toISOString() : '',
  };
}

// GET /api/v1/models/:id - 模型详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM models WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return apiError('模型不存在', 404, 404);
    }
    const model = rowToModel(result.rows[0] as Record<string, unknown>);
    return apiSuccess(model);
  } catch (err) {
    console.error('[models/:id GET] error:', err);
    return apiError('获取模型详情失败', 1, 500);
  }
}

// PUT /api/v1/models/:id - 更新模型
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();

    const existing = await queryDb('SELECT * FROM models WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return apiError('模型不存在', 404, 404);
    }

    const oldRow = existing.rows[0] as Record<string, unknown>;

    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    const updateable = [
      'name', 'provider', 'model_name', 'api_base',
      'connect_timeout', 'read_timeout', 'max_retries', 'retry_interval',
      'backoff_algorithm', 'input_price_per_million', 'output_price_per_million', 'enabled',
    ];

    for (const field of updateable) {
      if (body[field] !== undefined) {
        fields.push(`${field} = $${paramIndex}`);
        values.push(body[field]);
        paramIndex++;
      }
    }

    // api_key 单独处理：只有传入新 key 才更新
    if (body.api_key && body.api_key.length > 0 && !body.api_key.startsWith('****')) {
      fields.push(`api_key = $${paramIndex}`);
      values.push(body.api_key);
      paramIndex++;
    }

    fields.push(`updated_at = NOW()`);
    values.push(id);

    const result = await queryDb(
      `UPDATE models SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values,
    );

    const updated = rowToModel(result.rows[0] as Record<string, unknown>);

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action: AUDIT.MODEL_UPDATE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'model',
        resourceId: id,
        result: 'success',
        detail: { updated_fields: Object.keys(body) },
      });
    }

    return apiSuccess(updated, '更新成功');
  } catch (err) {
    console.error('[models/:id PUT] error:', err);
    return apiError('更新模型失败', 1, 500);
  }
}

// DELETE /api/v1/models/:id - 删除模型
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('DELETE FROM models WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return apiError('模型不存在', 404, 404);
    }

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action: AUDIT.MODEL_DELETE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'model',
        resourceId: id,
        result: 'success',
      });
    }

    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[models/:id DELETE] error:', err);
    return apiError('删除模型失败', 1, 500);
  }
}
