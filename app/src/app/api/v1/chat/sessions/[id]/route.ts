import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { rowToSession } from '../../utils';

// PATCH /api/v1/chat/sessions/:id - 重命名/修改 model/system_prompt
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));

    const existing = await queryDb(
      'SELECT id FROM chat_sessions WHERE id = $1',
      [id],
    );
    if (existing.rows.length === 0) {
      return apiError('会话不存在', 404, 404);
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    if (body.title !== undefined) {
      fields.push(`title = $${idx}`);
      values.push(body.title);
      idx++;
    }
    if (body.model !== undefined) {
      fields.push(`model = $${idx}`);
      values.push(body.model);
      idx++;
    }
    if (body.system_prompt !== undefined) {
      fields.push(`system_prompt = $${idx}`);
      values.push(body.system_prompt);
      idx++;
    }
    if (body.agent_id !== undefined) {
      fields.push(`agent_id = $${idx}`);
      values.push(typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : null);
      idx++;
    }

    if (fields.length === 0) {
      return apiError('没有可更新的字段', 1, 400);
    }

    values.push(id);
    const result = await queryDb(
      `UPDATE chat_sessions SET ${fields.join(', ')}, updated_at = NOW()
       WHERE id = $${idx} RETURNING *`,
      values,
    );

    const session = rowToSession(result.rows[0] as Record<string, unknown>);
    return apiSuccess(session, '更新成功');
  } catch (err) {
    console.error('[chat/sessions/:id PATCH] error:', err);
    return apiError('更新会话失败', 1, 500);
  }
}

// DELETE /api/v1/chat/sessions/:id - 删除会话（级联删除消息）
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const result = await queryDb(
      'DELETE FROM chat_sessions WHERE id = $1 RETURNING id',
      [id],
    );
    if (result.rows.length === 0) {
      return apiError('会话不存在', 404, 404);
    }
    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[chat/sessions/:id DELETE] error:', err);
    return apiError('删除会话失败', 1, 500);
  }
}
