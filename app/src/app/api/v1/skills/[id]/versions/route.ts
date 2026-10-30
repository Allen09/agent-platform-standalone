import { NextResponse } from 'next/server';
import { queryDb, apiError } from '@/lib/db';

// GET /api/v1/skills/:id/versions - 技能版本历史
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;

    // 先检查技能是否存在
    const skillResult = await queryDb('SELECT id, name FROM skills WHERE id = $1', [id]);
    if (skillResult.rows.length === 0) {
      return NextResponse.json(
        { code: 404, msg: '技能不存在', data: null },
        { status: 404 },
      );
    }

    // 检查是否有 skill_versions 表，有则查询，没有则返回当前版本
    try {
      const versionsResult = await queryDb(
        `SELECT version, changelog, author, created_at
         FROM skill_versions
         WHERE skill_id = $1
         ORDER BY created_at DESC`,
        [id],
      );
      return NextResponse.json({ code: 0, msg: 'success', data: versionsResult.rows });
    } catch {
      // 表不存在，返回当前技能版本作为单版本
      const skill = skillResult.rows[0] as Record<string, unknown>;
      return NextResponse.json({
        code: 0,
        msg: 'success',
        data: [
          {
            version: skill.version || '1.0.0',
            changelog: '初始版本',
            author: skill.author || '',
            created_at: skill.last_modified || new Date().toISOString(),
          },
        ],
      });
    }
  } catch (err) {
    console.error('[skills/:id/versions GET] error:', err);
    return apiError('获取版本历史失败', 1, 500);
  }
}
