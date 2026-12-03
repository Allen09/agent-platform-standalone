import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { createAuditApi, buildDeniedAudit } from '@/kernel/audit';
import { decideTenantResourceAccess } from '@/kernel/authz/access';
import { rowToMessage } from '../../../utils';

interface SessionOwnerRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  created_by: string | null;
}

// GET /api/v1/chat/sessions/:id/messages - 会话消息列表
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  try {
    const { id } = await params;

    const session = await queryDb<SessionOwnerRow>(
      `SELECT id, tenant_id, user_id, created_by
         FROM chat_sessions
        WHERE id = $1 AND tenant_id = $2
        LIMIT 1`,
      [id, actor.tenant_id],
    );
    const row = session.rows[0] ?? null;
    const access = decideTenantResourceAccess({
      actor: { id: actor.id, role: actor.role, tenantId: actor.tenant_id },
      resource: row
        ? { tenantId: row.tenant_id, ownerUserIds: [row.user_id, row.created_by] }
        : null,
    });
    if (access !== 'allow') {
      await createAuditApi({ scenarioKey: 'chat.session', tenantId: actor.tenant_id })
        .append(
          buildDeniedAudit({
            action: 'session.view_denied',
            actor: { id: actor.id, role: actor.role },
            resourceType: 'chat_session',
            resourceId: id,
            reason: access === 'not_found' ? 'not_found_or_cross_tenant' : 'not_owner',
          }),
        )
        .catch(() => undefined);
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
