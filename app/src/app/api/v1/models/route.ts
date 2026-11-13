import { queryDb, apiError, paginatedResponse, apiSuccess, fixNumericFields } from '@/lib/db';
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
    owner_id: (r.owner_id as string | null) ?? null,
    created_at: r.created_at ? new Date(r.created_at as string).toISOString() : '',
    updated_at: r.updated_at ? new Date(r.updated_at as string).toISOString() : '',
  };
}

// GET /api/v1/models - 模型列表（分页+搜索+筛选）
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1');
    const pageSize = parseInt(searchParams.get('page_size') || '20');
    const keyword = searchParams.get('keyword') || '';
    const provider = searchParams.get('provider') || '';
    const status = searchParams.get('status') || '';
    const sortBy = searchParams.get('sort_by') || 'created_at';
    const sortOrder = searchParams.get('sort_order') || 'desc';

    const allowedSort = ['name', 'provider', 'created_at', 'updated_at', 'today_calls', 'today_cost'];
    const safeSortBy = allowedSort.includes(sortBy) ? sortBy : 'created_at';
    const safeSortOrder = sortOrder === 'asc' ? 'ASC' : 'DESC';

    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (keyword) {
      conditions.push(`(name ILIKE $${paramIndex} OR model_name ILIKE $${paramIndex})`);
      params.push(`%${keyword}%`);
      paramIndex++;
    }
    if (provider && provider !== 'all') {
      conditions.push(`provider = $${paramIndex}`);
      params.push(provider);
      paramIndex++;
    }
    if (status === 'enabled') {
      conditions.push('enabled = TRUE');
    } else if (status === 'disabled') {
      conditions.push('enabled = FALSE');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await queryDb<{ count: string }>(
      `SELECT COUNT(*) as count FROM models ${whereClause}`,
      params,
    );
    const total = parseInt(countResult.rows[0].count, 10);

    const offset = (page - 1) * pageSize;
    params.push(pageSize, offset);

    const listResult = await queryDb(
      `SELECT * FROM models ${whereClause} ORDER BY ${safeSortBy} ${safeSortOrder} LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      params,
    );

    const list = listResult.rows.map((row) => rowToModel(row as Record<string, unknown>));

    return paginatedResponse(list, total, page, pageSize);
  } catch (err) {
    console.error('[models GET] error:', err);
    return apiError('获取模型列表失败', 1, 500);
  }
}

// POST /api/v1/models - 新增模型
export async function POST(request: Request) {
  try {
    const body = await request.json();

    if (!body.name || !body.provider || !body.model_name) {
      return apiError('名称、Provider 和 Model Name 不能为空', 1, 400);
    }

    // 生成 ID
    const newId = 'model-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

    const creator = await getCurrentUser(request).catch(() => null);

    const result = await queryDb(
      `INSERT INTO models (
        id, name, provider, model_name, api_base, api_key,
        connect_timeout, read_timeout, max_retries, retry_interval,
        backoff_algorithm, input_price_per_million, output_price_per_million, enabled, owner_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *`,
      [
        newId,
        body.name,
        body.provider,
        body.model_name,
        body.api_base || '',
        body.api_key || '',
        body.connect_timeout ?? 30000,
        body.read_timeout ?? 60000,
        body.max_retries ?? 3,
        body.retry_interval ?? 1000,
        body.backoff_algorithm || 'exponential',
        body.input_price_per_million ?? 0,
        body.output_price_per_million ?? 0,
        body.enabled ?? true,
        creator?.id ?? null,
      ],
    );

    const newModel = rowToModel(result.rows[0] as Record<string, unknown>);

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action: AUDIT.MODEL_CREATE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'model',
        resourceId: newId,
        result: 'success',
        detail: {
          name: body.name,
          provider: body.provider,
          model_name: body.model_name,
          enabled: body.enabled ?? true,
        },
      });
    }

    return apiSuccess(newModel, '创建成功');
  } catch (err) {
    console.error('[models POST] error:', err);
    return apiError('创建模型失败', 1, 500);
  }
}
