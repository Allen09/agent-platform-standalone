import { queryDb, apiError, apiSuccess } from '@/lib/db';
import type { ModelConfig } from '@/lib/types';

function maskKey(key: string): string {
  if (!key) return '';
  return `****${key.slice(-4)}`;
}

function rowToModel(row: Record<string, unknown>): ModelConfig {
  return {
    id: row.id as string,
    name: row.name as string,
    provider: row.provider as ModelConfig['provider'],
    model_name: row.model_name as string,
    api_base: row.api_base as string,
    api_key: row.api_key ? maskKey(row.api_key as string) : '',
    api_key_masked: true,
    connect_timeout: row.connect_timeout as number,
    read_timeout: row.read_timeout as number,
    max_retries: row.max_retries as number,
    retry_interval: row.retry_interval as number,
    backoff_algorithm: row.backoff_algorithm as ModelConfig['backoff_algorithm'],
    input_price_per_million: row.input_price_per_million as number,
    output_price_per_million: row.output_price_per_million as number,
    enabled: row.enabled as boolean,
    today_calls: (row.today_calls as number) || 0,
    today_cost: (row.today_cost as number) || 0,
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : '',
    updated_at: row.updated_at ? new Date(row.updated_at as string).toISOString() : '',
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
    return apiSuccess(updated, '更新成功');
  } catch (err) {
    console.error('[models/:id PUT] error:', err);
    return apiError('更新模型失败', 1, 500);
  }
}

// DELETE /api/v1/models/:id - 删除模型
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('DELETE FROM models WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return apiError('模型不存在', 404, 404);
    }
    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[models/:id DELETE] error:', err);
    return apiError('删除模型失败', 1, 500);
  }
}
