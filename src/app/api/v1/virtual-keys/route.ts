import { NextResponse } from 'next/server';
import { queryDb, apiError, apiSuccess } from '@/lib/db';
import type { VirtualKey } from '@/lib/types';

function rowToVirtualKey(row: Record<string, unknown>): VirtualKey {
  return {
    id: row.id as string,
    key: (row.key as string) || '',
    name: row.name as string,
    team_id: (row.team_id as string) || '',
    user_id: (row.user_id as string) || '',
    monthly_budget: (row.monthly_budget as number) || 0,
    used_budget: (row.used_budget as number) || 0,
    call_count: (row.call_count as number) || 0,
    enabled: row.enabled as boolean,
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : '',
    expires_at: row.expires_at ? new Date(row.expires_at as string).toISOString() : '',
  };
}

// GET /api/v1/virtual-keys - 虚拟密钥列表
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const keyword = searchParams.get('keyword') || '';
    const status = searchParams.get('status') || '';
    const page = parseInt(searchParams.get('page') || '1');
    const pageSize = parseInt(searchParams.get('page_size') || '20');

    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (keyword) {
      conditions.push(`(name ILIKE $${paramIndex} OR "key" ILIKE $${paramIndex})`);
      params.push(`%${keyword}%`);
      paramIndex++;
    }
    if (status === 'enabled') {
      conditions.push('enabled = TRUE');
    } else if (status === 'disabled') {
      conditions.push('enabled = FALSE');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await queryDb<{ count: string }>(
      `SELECT COUNT(*) as count FROM virtual_keys ${whereClause}`,
      params,
    );
    const total = parseInt(countResult.rows[0].count, 10);

    const offset = (page - 1) * pageSize;
    params.push(pageSize, offset);

    const listResult = await queryDb(
      `SELECT * FROM virtual_keys ${whereClause} ORDER BY created_at DESC LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      params,
    );

    const list = listResult.rows.map((row) => rowToVirtualKey(row as Record<string, unknown>));

    return NextResponse.json({
      code: 0,
      msg: 'success',
      data: { list, total, page, page_size: pageSize },
    });
  } catch (err) {
    console.error('[virtual-keys GET] error:', err);
    return apiError('获取虚拟密钥列表失败', 1, 500);
  }
}

// POST /api/v1/virtual-keys - 新增虚拟密钥
export async function POST(request: Request) {
  try {
    const body = await request.json();

    if (!body.name) {
      return apiError('名称不能为空', 1, 400);
    }

    // 生成随机 key 和 id
    const generatedKey = 'sk-vk-' + Math.random().toString(36).slice(2, 18) + Date.now().toString(36);
    const vkId = 'vk-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

    const result = await queryDb(
      `INSERT INTO virtual_keys (id, "key", name, team_id, user_id, monthly_budget, enabled, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        vkId,
        generatedKey,
        body.name,
        body.team_id || '',
        body.user_id || '',
        body.monthly_budget ?? 1000,
        body.enabled ?? true,
        body.expires_at || null,
      ],
    );

    const newKey = rowToVirtualKey(result.rows[0] as Record<string, unknown>);
    return apiSuccess(newKey, '创建成功');
  } catch (err) {
    console.error('[virtual-keys POST] error:', err);
    return apiError('创建虚拟密钥失败', 1, 500);
  }
}
