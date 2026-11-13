import { queryDb, apiError, apiSuccess, fixNumericFields } from '@/lib/db';
import { getCurrentUser, requireRole } from '@/lib/auth';
import type { VirtualKey } from '@/lib/types';

const VK_NUMERIC_FIELDS = ['monthly_budget', 'used_budget', 'call_count'];

function rowToVirtualKey(row: Record<string, unknown>): VirtualKey {
  const r = fixNumericFields(row, VK_NUMERIC_FIELDS);
  return {
    id: r.id as string,
    key: (r.key as string) || '',
    name: r.name as string,
    team_id: (r.team_id as string) || '',
    user_id: (r.user_id as string) || '',
    monthly_budget: (r.monthly_budget as number) || 0,
    used_budget: (r.used_budget as number) || 0,
    call_count: (r.call_count as number) || 0,
    enabled: r.enabled as boolean,
    created_at: r.created_at ? new Date(r.created_at as string).toISOString() : '',
    expires_at: r.expires_at ? new Date(r.expires_at as string).toISOString() : '',
  };
}

// GET /api/v1/virtual-keys - 虚拟密钥列表（data 直接为数组，与 mcp/tools 风格一致）
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const keyword = searchParams.get('keyword') || '';
    const status = searchParams.get('status') || '';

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

    const result = await queryDb(
      `SELECT * FROM virtual_keys ${whereClause} ORDER BY created_at DESC`,
      params,
    );

    const list = result.rows.map((row) => rowToVirtualKey(row as Record<string, unknown>));

    return apiSuccess(list);
  } catch (err) {
    console.error('[virtual-keys GET] error:', err);
    return apiError('获取虚拟密钥列表失败', 1, 500);
  }
}

// POST /api/v1/virtual-keys - 新增虚拟密钥（全局配置，仅管理员）
export async function POST(request: Request) {
  const user = await getCurrentUser(request);
  if (!user) return apiError('未登录', 401, 401);
  const denied = requireRole(user, 'admin');
  if (denied) return denied;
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
