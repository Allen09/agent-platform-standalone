import { NextResponse } from 'next/server';
import { queryDb, apiError, apiSuccess } from '@/lib/db';
import { getCurrentUser, requireRole } from '@/lib/auth';
import type { ModelAlias } from '@/lib/types';

function rowToAlias(row: Record<string, unknown>): ModelAlias {
  const modelsData = row.models as Array<Record<string, unknown>> | undefined;
  return {
    id: row.id as string,
    alias: row.alias as string,
    description: (row.description as string) || '',
    models: Array.isArray(modelsData)
      ? modelsData.map((m) => ({
          model_id: m.model_id as string,
          model_name: (m.model_name as string) || '',
          weight: (m.weight as number) || 0,
          priority: (m.priority as number) || 1,
        }))
      : [],
    enabled: Boolean(row.enabled ?? true),
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : '',
  };
}

// GET /api/v1/model-aliases/:id - 别名详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM model_aliases WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return apiError('别名不存在', 404, 404);
    }
    const alias = rowToAlias(result.rows[0] as Record<string, unknown>);
    return NextResponse.json({ code: 0, msg: 'success', data: alias });
  } catch (err) {
    console.error('[model-aliases/:id GET] error:', err);
    return apiError('获取别名详情失败', 1, 500);
  }
}

// PUT /api/v1/model-aliases/:id - 更新别名
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser(request);
  if (!user) return apiError('未登录', 401, 401);
  const denied = requireRole(user, 'admin');
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = await request.json();

    const existing = await queryDb('SELECT id FROM model_aliases WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return apiError('别名不存在', 404, 404);
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (body.alias !== undefined) {
      fields.push(`alias = $${paramIndex}`);
      values.push(body.alias);
      paramIndex++;
    }
    if (body.description !== undefined) {
      fields.push(`description = $${paramIndex}`);
      values.push(body.description);
      paramIndex++;
    }
    if (body.models !== undefined) {
      fields.push(`models = $${paramIndex}::jsonb`);
      values.push(JSON.stringify(body.models));
      paramIndex++;
    }
    if (typeof body.enabled === 'boolean') {
      fields.push(`enabled = $${paramIndex}`);
      values.push(body.enabled);
      paramIndex++;
    }

    values.push(id);
    const result = await queryDb(
      `UPDATE model_aliases SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values,
    );

    const updated = rowToAlias(result.rows[0] as Record<string, unknown>);
    return apiSuccess(updated, '更新成功');
  } catch (err) {
    console.error('[model-aliases/:id PUT] error:', err);
    return apiError('更新别名失败', 1, 500);
  }
}

// DELETE /api/v1/model-aliases/:id - 删除别名
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const user = await getCurrentUser(request);
  if (!user) return apiError('未登录', 401, 401);
  const denied = requireRole(user, 'admin');
  if (denied) return denied;
  try {
    const { id } = await params;
    const result = await queryDb('DELETE FROM model_aliases WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return apiError('别名不存在', 404, 404);
    }
    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[model-aliases/:id DELETE] error:', err);
    return apiError('删除别名失败', 1, 500);
  }
}
