import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { rowToSession } from '../utils';

// GET /api/v1/chat/sessions - 会话列表（当前租户 + 当前用户，按 updated_at 倒序）
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  try {
    const result = await queryDb(
      `SELECT * FROM chat_sessions
        WHERE tenant_id = $1 AND (user_id = $2 OR created_by = $2)
        ORDER BY updated_at DESC`,
      [actor.tenant_id, actor.id],
    );
    const sessions = (result.rows as unknown[]).map((r) =>
      rowToSession(r as Record<string, unknown>),
    );
    return apiSuccess(sessions);
  } catch (err) {
    console.error('[chat/sessions GET] error:', err);
    return apiError('获取会话列表失败', 1, 500);
  }
}

// POST /api/v1/chat/sessions - 新建会话
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const title = body.title || '新会话';
    const model = body.model || 'default-model';
    const systemPrompt = body.system_prompt || '';
    const agentId = typeof body.agent_id === 'string' && body.agent_id.trim() ? body.agent_id.trim() : null;
    const id = `chat-${Math.random().toString(36).slice(2, 10)}`;
    // 会话归属：后续记忆召回与知识检索按 tenant/user 做 ACL 前置过滤
    const actor = await getCurrentUser(request).catch(() => null);

    const result = await queryDb(
      `INSERT INTO chat_sessions (id, title, model, system_prompt, agent_id, tenant_id, user_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        id,
        title,
        model,
        systemPrompt,
        agentId,
        actor?.tenant_id ?? 't-default',
        actor?.id ?? null,
        actor?.id ?? null,
      ],
    );

    const session = rowToSession(result.rows[0] as Record<string, unknown>);
    return apiSuccess(session, '创建成功');
  } catch (err) {
    console.error('[chat/sessions POST] error:', err);
    return apiError('创建会话失败', 1, 500);
  }
}
