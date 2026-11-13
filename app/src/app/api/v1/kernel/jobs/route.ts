import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { maskResponse } from '@/kernel/masking';
import {
  instanceVisibilityParams,
  parsePage,
  tenantOf,
  textParam,
} from '@/lib/kernel-console';

export const runtime = 'nodejs';

interface JobRow {
  id: string;
  kind: string;
  status: string;
  payload: Record<string, unknown>;
  run_at: Date | string;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  instance_id: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  finished_at: Date | string | null;
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/jobs
 *
 * 失败 / 死信任务查询。默认返回 dead + failed，按租户 + 实例可见性过滤。
 *
 * query: status（逗号分隔，默认 dead,failed）, kind, instance_id, page, page_size
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const statuses = (textParam(url, 'status') ?? 'dead,failed')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const kind = textParam(url, 'kind');
  const instanceId = textParam(url, 'instance_id');

  const params: unknown[] = [
    ...instanceVisibilityParams(actor),
    statuses,
    kind,
    instanceId,
  ];
  const where = `WHERE j.status = ANY($5::text[])
       AND j.tenant_id = $1
       AND ( $6::text IS NULL OR j.kind = $6 )
       AND ( $7::text IS NULL OR j.instance_id = $7 )
       AND ( $2 = 'admin'
             OR ( i.id IS NOT NULL
                  AND ( i.initiator_user_id = $3
                        OR ( i.org_unit_id IS NOT NULL AND i.org_unit_id = $4 ) ) ) )`;

  const [list, total] = await Promise.all([
    queryDb<JobRow>(
      `SELECT j.id, j.kind, j.status, j.payload, j.run_at, j.attempts, j.max_attempts,
              j.last_error, j.instance_id, j.created_at, j.updated_at, j.finished_at
       FROM kernel_jobs j
       LEFT JOIN kernel_instances_all i ON i.id = j.instance_id
       ${where}
       ORDER BY j.updated_at DESC
       LIMIT $8 OFFSET $9`,
      [...params, pageSize, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total
       FROM kernel_jobs j
       LEFT JOIN kernel_instances_all i ON i.id = j.instance_id
       ${where}`,
      params,
    ),
  ]);

  const data = {
    items: list.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      payload: row.payload ?? {},
      run_at: iso(row.run_at),
      attempts: row.attempts,
      max_attempts: row.max_attempts,
      last_error: row.last_error,
      instance_id: row.instance_id,
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
      finished_at: iso(row.finished_at),
    })),
    total: Number(total.rows[0]?.total ?? 0),
    page,
    page_size: pageSize,
    status: statuses.join(','),
  };
  const masked = await maskResponse({
    tenantId: tenantOf(actor),
    data,
    endpoint: 'GET /api/v1/kernel/jobs',
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
