import { queryDb, apiSuccess, apiError } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth';
import { createAuditApi, buildDeniedAudit } from '@/kernel/audit';
import { decideTenantResourceAccess } from '@/kernel/authz/access';
import { rowToSession } from '../../utils';

interface SessionOwnerRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  created_by: string | null;
}

async function loadOwnedSession(
  actor: { id: string; role: string; tenant_id: string },
  id: string,
): Promise<{ row: SessionOwnerRow | null; access: 'allow' | 'not_found' | 'forbidden' }> {
  const { rows } = await queryDb<SessionOwnerRow>(
    `SELECT id, tenant_id, user_id, created_by
       FROM chat_sessions
      WHERE id = $1 AND tenant_id = $2
      LIMIT 1`,
    [id, actor.tenant_id],
  );
  const row = rows[0] ?? null;
  const access = decideTenantResourceAccess({
    actor: { id: actor.id, role: actor.role, tenantId: actor.tenant_id },
    resource: row
      ? { tenantId: row.tenant_id, ownerUserIds: [row.user_id, row.created_by] }
      : null,
  });
  return { row, access };
}

async function auditSessionDenied(
  actor: { id: string; role: string; tenant_id: string },
  action: string,
  id: string,
  reason: string,
): Promise<void> {
  await createAuditApi({ scenarioKey: 'chat.session', tenantId: actor.tenant_id })
    .append(
      buildDeniedAudit({
        action,
        actor: { id: actor.id, role: actor.role },
        resourceType: 'chat_session',
        resourceId: id,
        reason,
      }),
    )
    .catch(() => undefined);
}

// PATCH /api/v1/chat/sessions/:id - 重命名/修改 model/system_prompt
export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  try {
    const { id } = await params;
    const body = await request.json().catch(() => ({}));

    const { access } = await loadOwnedSession(actor, id);
    if (access !== 'allow') {
      await auditSessionDenied(
        actor,
        'session.update_denied',
        id,
        access === 'not_found' ? 'not_found_or_cross_tenant' : 'not_owner',
      );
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

    values.push(id, actor.tenant_id);
    const result = await queryDb(
      `UPDATE chat_sessions SET ${fields.join(', ')}, updated_at = NOW()
       WHERE id = $${idx} AND tenant_id = $${idx + 1} RETURNING *`,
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
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  try {
    const { id } = await params;
    const { access } = await loadOwnedSession(actor, id);
    if (access !== 'allow') {
      await auditSessionDenied(
        actor,
        'session.delete_denied',
        id,
        access === 'not_found' ? 'not_found_or_cross_tenant' : 'not_owner',
      );
      return apiError('会话不存在', 404, 404);
    }

    const result = await queryDb(
      `DELETE FROM chat_sessions
        WHERE id = $1 AND tenant_id = $2 AND (user_id = $3 OR created_by = $3)
        RETURNING id`,
      [id, actor.tenant_id, actor.id],
    );
    if (result.rows.length === 0) {
      await auditSessionDenied(actor, 'session.delete_denied', id, 'not_owner');
      return apiError('会话不存在', 404, 404);
    }
    return apiSuccess(null, '删除成功');
  } catch (err) {
    console.error('[chat/sessions/:id DELETE] error:', err);
    return apiError('删除会话失败', 1, 500);
  }
}
