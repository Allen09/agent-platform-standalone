import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { parsePage, tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

interface NotificationRow {
  id: string;
  user_id: string;
  kind: string;
  title: string;
  body: string | null;
  resource_type: string | null;
  resource_id: string | null;
  instance_id: string | null;
  read_at: Date | string | null;
  created_at: Date | string;
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/notifications
 *
 * 我的站内通知（审批待办 / 升级改派 / 审批结果）。
 * 租户硬隔离：tenant_id 与 user_id 同时作为查询条件，admin 也不能看他人通知。
 *
 * query: unread_only=1|0, page, page_size
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const unreadOnly = (url.searchParams.get('unread_only') ?? '') === '1';
  const tenantId = tenantOf(actor);

  const where = `WHERE tenant_id = $1 AND user_id = $2 AND ($3::boolean = FALSE OR read_at IS NULL)`;
  const params: unknown[] = [tenantId, actor.id, unreadOnly];

  const [list, total, unread] = await Promise.all([
    queryDb<NotificationRow>(
      `SELECT id, user_id, kind, title, body, resource_type, resource_id, instance_id, read_at, created_at
       FROM kernel_notifications ${where}
       ORDER BY created_at DESC LIMIT $4 OFFSET $5`,
      [...params, pageSize, offset],
    ),
    queryDb<{ total: string }>(`SELECT COUNT(*) AS total FROM kernel_notifications ${where}`, params),
    queryDb<{ unread: string }>(
      `SELECT COUNT(*) AS unread FROM kernel_notifications
       WHERE tenant_id = $1 AND user_id = $2 AND read_at IS NULL`,
      [tenantId, actor.id],
    ),
  ]);

  return apiSuccess({
    items: list.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      resource_type: row.resource_type,
      resource_id: row.resource_id,
      instance_id: row.instance_id,
      read_at: iso(row.read_at),
      created_at: iso(row.created_at),
    })),
    total: Number(total.rows[0]?.total ?? 0),
    unread: Number(unread.rows[0]?.unread ?? 0),
    page,
    page_size: pageSize,
  });
}
