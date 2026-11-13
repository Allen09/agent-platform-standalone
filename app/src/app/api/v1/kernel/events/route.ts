import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { maskResponse } from '@/kernel/masking';
import {
  instanceVisibilityClause,
  instanceVisibilityParams,
  parsePage,
  tenantOf,
  textParam,
} from '@/lib/kernel-console';

export const runtime = 'nodejs';

interface EventRow {
  id: string;
  scenario_key: string;
  event_key: string;
  idempotency_key: string;
  event_time: Date | string;
  payload: Record<string, unknown>;
  status: string;
  instance_id: string | null;
  consumed_by_instance_id: string | null;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  result: Record<string, unknown> | null;
  consumed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

/**
 * GET /api/v1/kernel/events
 *
 * 死信 / 事件查询（处置面数据源）。默认只返回 dead，可用 status=pending,dead 等过滤。
 * 可见范围：租户硬隔离 + 事件关联实例的可见性（admin / 发起人 / 同组织）。
 *
 * query: status（逗号分隔，默认 dead）, scenario_key, event_key, page, page_size
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const url = new URL(request.url);
  const { page, pageSize, offset } = parsePage(url);
  const statuses = (textParam(url, 'status') ?? 'dead')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const scenarioKey = textParam(url, 'scenario_key');
  const eventKey = textParam(url, 'event_key');

  const visibility = instanceVisibilityClause(1, 'i');
  const params: unknown[] = [
    ...instanceVisibilityParams(actor),
    statuses,
    scenarioKey,
    eventKey,
  ];
  const where = `WHERE e.status = ANY($5::text[])
       AND e.tenant_id = $1
       AND ( $6::text IS NULL OR e.scenario_key = $6 )
       AND ( $7::text IS NULL OR e.event_key = $7 )
       AND ${visibility}`;

  const [list, total] = await Promise.all([
    queryDb<EventRow>(
      `SELECT e.id, e.scenario_key, e.event_key, e.idempotency_key, e.event_time, e.payload,
              e.status, e.instance_id, e.consumed_by_instance_id, e.attempts, e.max_attempts,
              e.last_error, e.result, e.consumed_at, e.created_at, e.updated_at
       FROM kernel_events e
       LEFT JOIN kernel_instances_all i ON i.id = COALESCE(e.instance_id, e.consumed_by_instance_id)
       ${where}
       ORDER BY e.created_at DESC
       LIMIT $8 OFFSET $9`,
      [...params, pageSize, offset],
    ),
    queryDb<{ total: string }>(
      `SELECT COUNT(*) AS total
       FROM kernel_events e
       LEFT JOIN kernel_instances_all i ON i.id = COALESCE(e.instance_id, e.consumed_by_instance_id)
       ${where}`,
      params,
    ),
  ]);

  const data = {
    items: list.rows.map((row) => ({
      id: row.id,
      scenario_key: row.scenario_key,
      event_key: row.event_key,
      idempotency_key: row.idempotency_key,
      event_time: iso(row.event_time),
      payload: row.payload ?? {},
      status: row.status,
      instance_id: row.instance_id,
      consumed_by_instance_id: row.consumed_by_instance_id,
      attempts: row.attempts,
      max_attempts: row.max_attempts,
      last_error: row.last_error,
      result: row.result ?? null,
      consumed_at: iso(row.consumed_at),
      created_at: iso(row.created_at),
      updated_at: iso(row.updated_at),
    })),
    total: Number(total.rows[0]?.total ?? 0),
    page,
    page_size: pageSize,
    status: statuses.join(','),
  };
  const masked = await maskResponse({
    tenantId: tenantOf(actor),
    data,
    endpoint: 'GET /api/v1/kernel/events',
    actor: { id: actor.id, role: actor.role },
  });
  return apiSuccess(masked);
}
