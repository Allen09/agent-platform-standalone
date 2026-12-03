import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { hasPermission, PERMISSIONS } from '@/lib/roles';
import { createAuditApi, buildDeniedAudit } from '@/kernel/audit';
import { decideSessionReadAccess } from '@/kernel/authz/access';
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
    const access = decideSessionReadAccess({
      actor: { id: actor.id, role: actor.assigned_role, tenantId: actor.tenant_id },
      resource: row
        ? { tenantId: row.tenant_id, ownerUserIds: [row.user_id, row.created_by] }
        : null,
      canViewAny: hasPermission(actor.assigned_role, PERMISSIONS.CHAT_SESSION_VIEW_ANY),
    });
    if (access === 'not_found' || access === 'forbidden') {
      await createAuditApi({ scenarioKey: 'chat.session', tenantId: actor.tenant_id })
        .append(
          buildDeniedAudit({
            action: 'session.view_denied',
            actor: { id: actor.id, role: actor.assigned_role },
            resourceType: 'chat_session',
            resourceId: id,
            reason: access === 'not_found' ? 'not_found_or_cross_tenant' : 'no_permission',
          }),
        )
        .catch(() => undefined);
      return apiError('会话不存在', 404, 404);
    }

    if (access === 'view_any' && row) {
      await createAuditApi({ scenarioKey: 'chat.session', tenantId: actor.tenant_id })
        .append({
          category: 'decision',
          action: 'session.view_any_used',
          actor: { id: actor.id, role: actor.assigned_role },
          resourceType: 'chat_session',
          resourceId: id,
          result: 'success',
          payload: {
            scope: 'messages',
            target_session_id: id,
            target_tenant_id: row.tenant_id,
            target_owner_id: row.user_id ?? row.created_by ?? null,
          },
        })
        .catch(() => undefined);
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
