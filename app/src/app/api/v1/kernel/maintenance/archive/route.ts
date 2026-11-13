import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, getDbPool } from '@/lib/db';
import { tenantOf } from '@/lib/kernel-console';
import { createAuditApi } from '@/kernel/audit';
import { toErrorResponse } from '@/kernel/errors';
import { isPlatformAdmin } from '@/kernel/policy/access';

export const runtime = 'nodejs';

/**
 * POST /api/v1/kernel/maintenance/archive
 *
 * 运行时表与历史表分离的切换与归档路径：
 *   - 在线表：kernel_instances / kernel_run_events（只保留活跃 + 近期数据）
 *   - 历史表：kernel_instances_history / kernel_run_events_history（只追加）
 *   - 查询侧：kernel_instances_all / kernel_run_events_all（UNION ALL 视图，调用方无感）
 *
 * 租户边界（本接口的硬约束）：
 *   - 默认只归档**调用者所属租户**的数据（dry-run 与 execute 同口径）；
 *   - 跨租户需要显式 `tenant_id`，且只允许平台管理员；
 *   - `all_tenants=true` 仅平台管理员可用；
 *   - 租户管理员请求其他租户 / all_tenants 一律 403 并写审计。
 *
 * 默认 dry-run：只统计可选归档的行数；body.execute=true 才搬移，整段一个事务。
 *
 * body:
 *   { execute?, older_than_days?=30, before?, limit?=5000, tenant_id?, all_tenants? }
 */
export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('仅管理员可执行归档', 403, 403);

  let body: Record<string, unknown> = {};
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  const actorTenant = tenantOf(actor);
  const platform = isPlatformAdmin(actor);
  const requestedTenant =
    typeof body.tenant_id === 'string' && body.tenant_id.trim() ? body.tenant_id.trim() : null;
  const allTenants = body.all_tenants === true;

  const audit = createAuditApi({ scenarioKey: 'kernel.maintenance', tenantId: actorTenant });

  // ---- 租户边界判定 ----
  let scope: { mode: 'tenant' | 'all'; tenantId: string | null };
  if (allTenants) {
    if (!platform) {
      await audit
        .append({
          category: 'error',
          action: 'archive.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_archive',
          resourceId: 'all_tenants',
          result: 'denied',
          payload: { reason: 'all_tenants 仅平台管理员可用', actor_tenant: actorTenant },
        })
        .catch(() => undefined);
      return apiError('跨租户归档仅平台管理员可用', 403, 403);
    }
    scope = { mode: 'all', tenantId: null };
  } else if (requestedTenant && requestedTenant !== actorTenant) {
    if (!platform) {
      await audit
        .append({
          category: 'error',
          action: 'archive.denied',
          actor: { id: actor.id, role: actor.role },
          resourceType: 'kernel_archive',
          resourceId: requestedTenant,
          result: 'denied',
          payload: { reason: '跨租户归档被拒绝', actor_tenant: actorTenant, requested_tenant: requestedTenant },
        })
        .catch(() => undefined);
      return apiError('禁止跨租户归档', 403, 403);
    }
    scope = { mode: 'tenant', tenantId: requestedTenant };
  } else {
    scope = { mode: 'tenant', tenantId: actorTenant };
  }

  const execute = body.execute === true;
  const days = Number(body.older_than_days ?? 30);
  const olderThanDays = Number.isFinite(days) && days >= 0 ? Math.trunc(days) : 30;
  const limitRaw = Number(body.limit ?? 5000);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.trunc(limitRaw), 50000) : 5000;
  const before = typeof body.before === 'string' && body.before.trim() ? body.before.trim() : null;
  const cutoff = before ? new Date(before) : new Date(Date.now() - olderThanDays * 24 * 3600 * 1000);
  if (Number.isNaN(cutoff.getTime())) return apiError('before 不是合法时间', 400, 400);

  const scoped = scope.mode === 'tenant';
  const instanceTenantFilter = scoped ? `AND i.tenant_id = $2` : '';
  const eventTenantFilter = scoped ? `AND e.tenant_id = $2` : '';
  const scopeParams: unknown[] = scoped ? [cutoff.toISOString(), scope.tenantId] : [cutoff.toISOString()];

  let inTx = false;
  const client = await getDbPool().connect();
  try {
    // 预览（dry-run 与 execute 共用同一口径，避免「预演看到的数量」和「真实搬移」不一致）
    const preview = await client.query<{ instances: string; events: string }>(
      `SELECT
         (SELECT COUNT(*) FROM kernel_instances i
           WHERE i.closed_at IS NOT NULL AND i.closed_at < $1 ${instanceTenantFilter}) AS instances,
         (SELECT COUNT(*) FROM kernel_run_events e
           WHERE e.created_at < $1 ${eventTenantFilter}
             AND (e.instance_id IS NULL OR EXISTS (
               SELECT 1 FROM kernel_instances i
                WHERE i.id = e.instance_id AND i.closed_at IS NOT NULL AND i.closed_at < $1
                  ${scoped ? 'AND i.tenant_id = $2' : ''}
             ))) AS events`,
      scopeParams,
    );
    const eligibleInstances = Number(preview.rows[0]?.instances ?? 0);
    const eligibleEvents = Number(preview.rows[0]?.events ?? 0);

    if (!execute) {
      return apiSuccess({
        mode: 'dry_run',
        scope: { mode: scope.mode, tenant_id: scope.tenantId },
        cutoff: cutoff.toISOString(),
        eligible: { instances: eligibleInstances, events: eligibleEvents },
        online: await onlineCounts(client, scope.tenantId),
        history: await historyCounts(client, scope.tenantId),
      });
    }

    if (eligibleInstances === 0 && eligibleEvents === 0) {
      return apiSuccess({
        mode: 'execute',
        scope: { mode: scope.mode, tenant_id: scope.tenantId },
        cutoff: cutoff.toISOString(),
        moved: { instances: 0, events: 0 },
        online: await onlineCounts(client, scope.tenantId),
        history: await historyCounts(client, scope.tenantId),
      });
    }

    await client.query('BEGIN');
    inTx = true;
    // 串行化并发归档：同一时刻只允许一个归档事务
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('kernel.archive'))`);

    await client.query(
      `CREATE TEMP TABLE tmp_archive_instances ON COMMIT DROP AS
         SELECT i.id FROM kernel_instances i
          WHERE i.closed_at IS NOT NULL AND i.closed_at < $1 ${instanceTenantFilter}
          LIMIT $${scopeParams.length + 1}`,
      [...scopeParams, limit],
    );

    const movedInstances = await client.query(
      `INSERT INTO kernel_instances_history
         SELECT i.* FROM kernel_instances i
           JOIN tmp_archive_instances t ON t.id = i.id`,
    );
    const movedEvents = await client.query(
      `INSERT INTO kernel_run_events_history
         SELECT e.* FROM kernel_run_events e
          WHERE e.instance_id IN (SELECT id FROM tmp_archive_instances)`,
    );
    // 先删事件再删实例：在线事件表对实例有引用方向，顺序反了会留下脏引用
    await client.query(
      `DELETE FROM kernel_run_events WHERE instance_id IN (SELECT id FROM tmp_archive_instances)`,
    );
    await client.query(
      `DELETE FROM kernel_instances WHERE id IN (SELECT id FROM tmp_archive_instances)`,
    );
    await client.query(
      `UPDATE kernel_instances_history SET archived_at = NOW()
        WHERE archived_at IS NULL AND id IN (SELECT id FROM tmp_archive_instances)`,
    ).catch(() => undefined);
    await client.query('COMMIT');
    inTx = false;

    const moved = {
      instances: movedInstances.rowCount ?? 0,
      events: movedEvents.rowCount ?? 0,
    };
    await audit
      .append({
        category: 'decision',
        action: 'archive.executed',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_archive',
        resourceId: `${scope.mode}:${scope.tenantId ?? 'all'}`,
        payload: {
          scope_mode: scope.mode,
          scope_tenant: scope.tenantId,
          cutoff: cutoff.toISOString(),
          limit,
          moved,
        },
      })
      .catch(() => undefined);

    return apiSuccess({
      mode: 'execute',
      scope: { mode: scope.mode, tenant_id: scope.tenantId },
      cutoff: cutoff.toISOString(),
      moved,
      online: await onlineCounts(client, scope.tenantId),
      history: await historyCounts(client, scope.tenantId),
      query_views: ['kernel_instances_all', 'kernel_run_events_all'],
    });
  } catch (err) {
    if (inTx) await client.query('ROLLBACK').catch(() => undefined);
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  } finally {
    client.release();
  }
}

async function onlineCounts(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  tenantId: string | null,
) {
  const { rows } = await client.query(
    `SELECT
       (SELECT COUNT(*) FROM kernel_instances ${tenantId ? 'WHERE tenant_id = $1' : ''}) AS instances,
       (SELECT COUNT(*) FROM kernel_run_events ${tenantId ? 'WHERE tenant_id = $1' : ''}) AS events`,
    tenantId ? [tenantId] : [],
  );
  return { instances: Number(rows[0]?.instances ?? 0), events: Number(rows[0]?.events ?? 0) };
}

async function historyCounts(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  tenantId: string | null,
) {
  const { rows } = await client.query(
    `SELECT
       (SELECT COUNT(*) FROM kernel_instances_history ${tenantId ? 'WHERE tenant_id = $1' : ''}) AS instances,
       (SELECT COUNT(*) FROM kernel_run_events_history ${tenantId ? 'WHERE tenant_id = $1' : ''}) AS events`,
    tenantId ? [tenantId] : [],
  );
  return { instances: Number(rows[0]?.instances ?? 0), events: Number(rows[0]?.events ?? 0) };
}

/**
 * GET：维护面自检（表与视图是否就绪），运维排障用。
 * 租户管理员只看到本租户计数；平台管理员可用 tenant_id / all_tenants 查看范围。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('仅管理员可查看归档状态', 403, 403);

  const url = new URL(request.url);
  const actorTenant = tenantOf(actor);
  const platform = isPlatformAdmin(actor);
  const requestedTenant = url.searchParams.get('tenant_id');
  const allTenants = url.searchParams.get('all_tenants') === 'true';
  const tenantScope = allTenants && platform ? null : requestedTenant && platform ? requestedTenant : actorTenant;

  const client = await getDbPool().connect();
  try {
    return apiSuccess({
      scope: { mode: tenantScope ? 'tenant' : 'all', tenant_id: tenantScope },
      online: await onlineCounts(client, tenantScope),
      history: await historyCounts(client, tenantScope),
      views: {
        kernel_instances_all: await viewCount(client, 'kernel_instances_all', tenantScope),
        kernel_run_events_all: await viewCount(client, 'kernel_run_events_all', tenantScope),
      },
    });
  } catch (err) {
    const mapped = toErrorResponse(err);
    return Response.json(mapped.body, { status: mapped.status });
  } finally {
    client.release();
  }
}

async function viewCount(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  view: string,
  tenantId: string | null,
): Promise<number> {
  const { rows } = await client.query(
    `SELECT COUNT(*) AS total FROM ${view} ${tenantId ? 'WHERE tenant_id = $1' : ''}`,
    tenantId ? [tenantId] : [],
  );
  return Number(rows[0]?.total ?? 0);
}
