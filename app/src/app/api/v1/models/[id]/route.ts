import { queryDb, apiError, apiSuccess, fixNumericFields } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { requireResourceWrite } from '@/lib/access';
import { AUDIT, recordAudit } from '@/lib/audit';
import {
  findLlmModelFreeTextReferences,
  findLlmModelReferences,
  strictFreeTextRefsEnabled,
} from '@/lib/llm-references';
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
    const accessActor = await getCurrentUser(request);
    if (!accessActor) return apiError('未登录', 401, 401);
    const denied = await requireResourceWrite(accessActor, 'models', id);
    if (denied) return denied;

    const body = await request.json();

    const existing = await queryDb('SELECT id FROM models WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return apiError('模型不存在', 404, 404);
    }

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
    const accessActor = await getCurrentUser(request);
    if (!accessActor) return apiError('未登录', 401, 401);
    const denied = await requireResourceWrite(accessActor, 'models', id);
    if (denied) return denied;

    const existing = await queryDb('SELECT id, name FROM models WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return apiError('模型不存在', 404, 404);
    }
    const modelName = String((existing.rows[0] as Record<string, unknown>).name ?? '');

    // 引用保护：工作流仍通过别名/模型引用时禁止删除（无引用时行为保持不变）
    const references = await findLlmModelReferences(id, modelName);
    // 严格模式（LLM_DELETE_STRICT_REFS=1）：额外扫描提示词等自由文本，命中即拦截
    const strictMode = strictFreeTextRefsEnabled();
    const freeTextReferences = strictMode ? await findLlmModelFreeTextReferences(id, modelName) : [];
    if (references.length > 0 || freeTextReferences.length > 0) {
      const actor = await getCurrentUser(request).catch(() => null);
      if (actor) {
        await recordAudit({
          action: AUDIT.MODEL_DELETE_BLOCKED,
          actor: { id: actor.id, email: actor.email, role: actor.role },
          request,
          resourceType: 'model',
          resourceId: id,
          result: 'failure',
          detail: {
            references: references.slice(0, 10),
            free_text_references: freeTextReferences.slice(0, 10),
            strict_mode: strictMode,
          },
        });
      }
      const total = references.length + freeTextReferences.length;
      return Response.json(
        {
          code: 1,
          msg:
            freeTextReferences.length > 0
              ? `该模型仍被 ${references.length} 个结构化引用和 ${freeTextReferences.length} 处自由文本引用（提示词/别名），请先解除引用后再删除`
              : `该模型仍被 ${total} 个工作流节点引用，请先解除引用后再删除`,
          data: {
            references,
            free_text_references: freeTextReferences,
            strict_mode: strictMode,
          },
        },
        { status: 409 },
      );
    }

    await queryDb('DELETE FROM models WHERE id = $1', [id]);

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
