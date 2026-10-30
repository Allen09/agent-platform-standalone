import { NextResponse } from 'next/server';
import { queryDb, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { AUDIT, recordAudit } from '@/lib/audit';
import type { Skill, SkillFile } from '@/lib/types';

function rowToSkill(row: Record<string, unknown>): Skill {
  return {
    id: row.id as string,
    name: row.name as string,
    description: (row.description as string) || '',
    version: (row.version as string) || '0.1.0',
    category: (row.category as string) || 'general',
    tags: (row.tags as string[]) || [],
    author: (row.author as string) || '',
    status: (row.status as Skill['status']) || 'draft',
    content: (row.content as string) || '',
    last_modified: row.last_modified
      ? new Date(row.last_modified as string).toISOString()
      : '',
    references: (row.references as SkillFile[]) || [],
    scripts: (row.scripts as SkillFile[]) || [],
    assets: (row.assets as SkillFile[]) || [],
  };
}

// GET /api/v1/skills - 技能列表（分页+搜索+筛选）
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get('page') || '1');
    const pageSize = parseInt(searchParams.get('page_size') || '20');
    const keyword = searchParams.get('keyword') || '';
    const status = searchParams.get('status') || '';
    const category = searchParams.get('category') || '';
    const tag = searchParams.get('tag') || '';
    const sortBy = searchParams.get('sort_by') || 'last_modified';
    const sortOrder = searchParams.get('sort_order') || 'desc';

    const allowedSort = ['name', 'version', 'category', 'status', 'last_modified', 'created_at'];
    const safeSortBy = allowedSort.includes(sortBy) ? sortBy : 'last_modified';
    const safeSortOrder = sortOrder === 'asc' ? 'ASC' : 'DESC';

    const conditions: string[] = [];
    const params: unknown[] = [];
    let paramIndex = 1;

    if (keyword) {
      conditions.push(`(name ILIKE $${paramIndex} OR description ILIKE $${paramIndex})`);
      params.push(`%${keyword}%`);
      paramIndex++;
    }
    if (status && status !== 'all') {
      conditions.push(`status = $${paramIndex}`);
      params.push(status);
      paramIndex++;
    }
    if (category && category !== 'all') {
      conditions.push(`category = $${paramIndex}`);
      params.push(category);
      paramIndex++;
    }
    if (tag) {
      conditions.push(`tags @> $${paramIndex}::jsonb`);
      params.push(JSON.stringify([tag]));
      paramIndex++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await queryDb<{ count: string }>(
      `SELECT COUNT(*) as count FROM skills ${whereClause}`,
      params,
    );
    const total = parseInt(countResult.rows[0].count, 10);

    const offset = (page - 1) * pageSize;
    params.push(pageSize, offset);

    const listResult = await queryDb(
      `SELECT id, name, description, version, category, tags, author, status, last_modified
       FROM skills ${whereClause}
       ORDER BY ${safeSortBy} ${safeSortOrder}
       LIMIT $${paramIndex} OFFSET $${paramIndex + 1}`,
      params,
    );

    const list = listResult.rows.map((row) => rowToSkill(row as Record<string, unknown>));

    return NextResponse.json({
      code: 0,
      msg: 'success',
      data: { list, total, page, page_size: pageSize },
    });
  } catch (err) {
    console.error('[skills GET] error:', err);
    return apiError('获取技能列表失败', 1, 500);
  }
}

// POST /api/v1/skills - 新增技能
export async function POST(request: Request) {
  try {
    const body = await request.json();

    if (!body.name) {
      return apiError('技能名称不能为空', 1, 400);
    }
    if (!/^[a-z][a-z0-9-]{2,49}$/.test(body.name)) {
      return apiError('名称必须是小写字母数字连字符，3-50位', 1, 400);
    }
    if (!body.description || body.description.length < 10) {
      return apiError('描述至少10个字符', 1, 400);
    }

    // 生成 ID
    const skillId = 'skill-' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

    const result = await queryDb(
      `INSERT INTO skills (
        id, name, description, version, category, tags, author, status, content,
        "references", scripts, assets
      ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10::jsonb, $11::jsonb, $12::jsonb)
      RETURNING *`,
      [
        skillId,
        body.name,
        body.description,
        body.version || '0.1.0',
        body.category || 'general',
        JSON.stringify(body.tags || []),
        body.author || '',
        body.status || 'draft',
        body.content || `# ${body.name}\n\n${body.description}\n`,
        JSON.stringify(body.references || []),
        JSON.stringify(body.scripts || []),
        JSON.stringify(body.assets || []),
      ],
    );

    const newSkill = rowToSkill(result.rows[0] as Record<string, unknown>);

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action: AUDIT.SKILL_CREATE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'skill',
        resourceId: skillId,
        result: 'success',
        detail: { name: body.name, category: body.category || 'general' },
      });
    }

    return NextResponse.json({ code: 0, msg: '创建成功', data: newSkill });
  } catch (err) {
    console.error('[skills POST] error:', err);
    if (err instanceof Error && err.message.includes('duplicate key')) {
      return apiError('技能名称已存在', 1, 400);
    }
    return apiError('创建技能失败', 1, 500);
  }
}
