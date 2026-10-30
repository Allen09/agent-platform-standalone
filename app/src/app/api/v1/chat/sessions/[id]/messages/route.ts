import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { rowToMessage } from '../../../utils';

// GET /api/v1/chat/sessions/:id/messages - 会话消息列表
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;

    const session = await queryDb(
      'SELECT id FROM chat_sessions WHERE id = $1',
      [id],
    );
    if (session.rows.length === 0) {
      return apiError('会话不存在', 404, 404);
    }

    const result = await queryDb(
      'SELECT * FROM chat_messages WHERE session_id = $1 ORDER BY created_at ASC',
      [id],
    );

    const messages = (result.rows as unknown[]).map((r) =>
      rowToMessage(r as Record<string, unknown>),
    );
    return apiSuccess(messages);
  } catch (err) {
    console.error('[chat/sessions/:id/messages GET] error:', err);
    return apiError('获取消息列表失败', 1, 500);
  }
}
