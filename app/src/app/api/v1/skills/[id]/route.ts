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

// GET /api/v1/skills/:id - 技能详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('SELECT * FROM skills WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      return NextResponse.json(
        { code: 404, msg: '技能不存在', data: null },
        { status: 404 },
      );
    }
    const skill = rowToSkill(result.rows[0] as Record<string, unknown>);
    return NextResponse.json({ code: 0, msg: 'success', data: skill });
  } catch (err) {
    console.error('[skills/:id GET] error:', err);
    return apiError('获取技能详情失败', 1, 500);
  }
}

// PUT /api/v1/skills/:id - 更新技能
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();

    const existing = await queryDb('SELECT id FROM skills WHERE id = $1', [id]);
    if (existing.rows.length === 0) {
      return NextResponse.json(
        { code: 404, msg: '技能不存在', data: null },
        { status: 404 },
      );
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    let paramIndex = 1;

    const simpleFields = ['name', 'description', 'version', 'category', 'author', 'status', 'content'];
    for (const field of simpleFields) {
      if (body[field] !== undefined) {
        fields.push(`${field} = $${paramIndex}`);
        values.push(body[field]);
        paramIndex++;
      }
    }

    if (body.tags !== undefined) {
      fields.push(`tags = $${paramIndex}::jsonb`);
      values.push(JSON.stringify(body.tags));
      paramIndex++;
    }
    if (body.references !== undefined) {
      fields.push(`"references" = $${paramIndex}::jsonb`);
      values.push(JSON.stringify(body.references));
      paramIndex++;
    }
    if (body.scripts !== undefined) {
      fields.push(`scripts = $${paramIndex}::jsonb`);
      values.push(JSON.stringify(body.scripts));
      paramIndex++;
    }
    if (body.assets !== undefined) {
      fields.push(`assets = $${paramIndex}::jsonb`);
      values.push(JSON.stringify(body.assets));
      paramIndex++;
    }

    fields.push(`last_modified = NOW()`);
    values.push(id);

    const result = await queryDb(
      `UPDATE skills SET ${fields.join(', ')} WHERE id = $${paramIndex} RETURNING *`,
      values,
    );

    const updated = rowToSkill(result.rows[0] as Record<string, unknown>);

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action: AUDIT.SKILL_UPDATE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'skill',
        resourceId: id,
        result: 'success',
        detail: { updated_fields: Object.keys(body) },
      });
    }

    return NextResponse.json({ code: 0, msg: '更新成功', data: updated });
  } catch (err) {
    console.error('[skills/:id PUT] error:', err);
    return apiError('更新技能失败', 1, 500);
  }
}

// DELETE /api/v1/skills/:id - 删除技能
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb('DELETE FROM skills WHERE id = $1 RETURNING id', [id]);
    if (result.rows.length === 0) {
      return NextResponse.json(
        { code: 404, msg: '技能不存在', data: null },
        { status: 404 },
      );
    }

    const actor = await getCurrentUser(request).catch(() => null);
    if (actor) {
      await recordAudit({
        action: AUDIT.SKILL_DELETE,
        actor: { id: actor.id, email: actor.email, role: actor.role },
        request,
        resourceType: 'skill',
        resourceId: id,
        result: 'success',
      });
    }

    return NextResponse.json({ code: 0, msg: '删除成功', data: null });
  } catch (err) {
    console.error('[skills/:id DELETE] error:', err);
    return apiError('删除技能失败', 1, 500);
  }
}
