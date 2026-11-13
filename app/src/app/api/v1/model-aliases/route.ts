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

// GET /api/v1/model-aliases - 别名列表
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const keyword = searchParams.get('keyword') || '';

    let sql = 'SELECT * FROM model_aliases';
    const params: unknown[] = [];

    if (keyword) {
      sql += ' WHERE alias ILIKE $1 OR description ILIKE $1';
      params.push(`%${keyword}%`);
    }
    sql += ' ORDER BY created_at DESC';

    const result = await queryDb(sql, params);
    const list = result.rows.map((row) => rowToAlias(row as Record<string, unknown>));
    return NextResponse.json({ code: 0, msg: 'success', data: list });
  } catch (err) {
    console.error('[model-aliases GET] error:', err);
    return apiError('获取别名列表失败', 1, 500);
  }
}

// POST /api/v1/model-aliases - 新增别名
export async function POST(request: Request) {
  const user = await getCurrentUser(request);
  if (!user) return apiError('未登录', 401, 401);
  const denied = requireRole(user, 'admin');
  if (denied) return denied;
  try {
    const body = await request.json();

    if (!body.alias) {
      return apiError('别名不能为空', 1, 400);
    }

    const result = await queryDb(
      `INSERT INTO model_aliases (alias, description, models, enabled)
       VALUES ($1, $2, $3::jsonb, $4)
       RETURNING *`,
      [body.alias, body.description || '', JSON.stringify(body.models || []), body.enabled ?? true],
    );

    const newAlias = rowToAlias(result.rows[0] as Record<string, unknown>);
    return apiSuccess(newAlias, '创建成功');
  } catch (err) {
    console.error('[model-aliases POST] error:', err);
    return apiError('创建别名失败', 1, 500);
  }
}
