import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import {
  createAuditApi,
  decodeAuditVerifyCursor,
  encodeAuditVerifyCursor,
  verifyTenantAuditChain,
} from '@/kernel/audit';
import { tenantOf } from '@/lib/kernel-console';

export const runtime = 'nodejs';

const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 2000;

function parseSeq(raw: string | null): number | null | 'invalid' {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 'invalid';
  return Math.trunc(n);
}

/**
 * GET /api/v1/kernel/audit/verify?from_seq=0&to_seq=1000&page_size=500&cursor=...
 *
 * 按「登录身份所属租户 + seq 区间」校验审计哈希链，结果可直接交给外部审计方。
 *
 * 分页：
 *   - page_size 缺省 500，最大 2000；区间过大时返回 complete=false + next_from_seq；
 *   - 客户端把返回的 cursor 原样带回，服务端按 cursor.anchor_hash 续算，
 *     并把累计结论（已校验条数、是否发现断链、总判定 ok）一起返回；
 *   - cursor 里绑定 tenantId，换租户续算一律 403 + 审计。
 *
 * 租户条件来自登录身份，显式传 tenant_id 且不等于登录租户 → 403 + 审计拒绝
 * （admin 也不能跨租户）。每次校验本身也写审计。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const tenantId = tenantOf(actor);
  const url = new URL(request.url);
  const audit = createAuditApi({ scenarioKey: 'kernel.audit', tenantId });

  const requestedTenant = (url.searchParams.get('tenant_id') ?? '').trim();
  if (requestedTenant && requestedTenant !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'audit.chain_verify_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_audit_chain',
      resourceId: requestedTenant,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: requestedTenant },
    });
    return apiError('不能校验其它租户的审计链', 403, 403);
  }

  const cursorToken = (url.searchParams.get('cursor') ?? '').trim();
  const cursor = cursorToken ? decodeAuditVerifyCursor(cursorToken) : null;
  if (cursorToken && !cursor) return apiError('cursor 不合法');

  if (cursor && cursor.tenantId !== tenantId) {
    await audit.append({
      category: 'denied',
      action: 'audit.chain_verify_cursor_cross_tenant_denied',
      actor: { id: actor.id, role: actor.role },
      resourceType: 'kernel_audit_chain',
      resourceId: cursor.tenantId,
      result: 'denied',
      payload: { tenant_id: tenantId, target_tenant_id: cursor.tenantId },
    });
    return apiError('不能续算其它租户的审计链校验', 403, 403);
  }

  const from = parseSeq(url.searchParams.get('from_seq'));
  const to = parseSeq(url.searchParams.get('to_seq'));
  if (from === 'invalid' || to === 'invalid') {
    return apiError('from_seq / to_seq 必须是非负整数');
  }
  const fromSeq = from ?? 0;
  const toSeq = to ?? null;
  if (toSeq !== null && toSeq < fromSeq) {
    return apiError('to_seq 不能小于 from_seq');
  }

  const rawPageSize = parseSeq(url.searchParams.get('page_size'));
  if (rawPageSize === 'invalid') return apiError('page_size 必须是非负整数');
  const pageSize =
    rawPageSize === null
      ? DEFAULT_PAGE_SIZE
      : Math.min(Math.max(1, rawPageSize), MAX_PAGE_SIZE);

  const result = await verifyTenantAuditChain({
    tenantId,
    fromSeq,
    toSeq,
    pageSize,
    cursor,
  });

  const nextCursor =
    result.complete
      ? null
      : encodeAuditVerifyCursor({
          v: 1,
          tenantId,
          fromSeq: result.nextFromSeq ?? result.fromSeq,
          toSeq: result.toSeq,
          anchorHash: result.anchorHash ?? '',
          ok: result.ok,
          checked: result.checked,
          checkedAll: result.checkedAll,
          pages: (cursor?.pages ?? 0) + 1,
          firstSeq: result.firstSeq,
          lastSeq: result.lastSeq,
          headHash: result.headHash,
          brokenAt: result.brokenAt,
          brokenScope: result.brokenScope,
        });

  await audit.append({
    category: 'decision',
    action: 'audit.chain_verified',
    actor: { id: actor.id, role: actor.role },
    resourceType: 'kernel_audit_chain',
    resourceId: tenantId,
    result: result.ok ? 'success' : 'failure',
    payload: {
      tenant_id: tenantId,
      from_seq: result.fromSeq,
      to_seq: result.toSeq,
      page_size: pageSize,
      page: (cursor?.pages ?? 0) + 1,
      ok: result.ok,
      complete: result.complete,
      checked: result.checked,
      checked_all: result.checkedAll,
      broken_at: result.brokenAt,
      broken_scope: result.brokenScope,
    },
  });

  return apiSuccess({
    tenant_id: result.tenantId,
    from_seq: result.fromSeq,
    to_seq: result.toSeq,
    ok: result.ok,
    complete: result.complete,
    next_from_seq: result.nextFromSeq,
    anchor_hash: result.anchorHash,
    page_rows: result.pageRows,
    checked: result.checked,
    checked_all: result.checkedAll,
    first_seq: result.firstSeq,
    last_seq: result.lastSeq,
    broken_at: result.brokenAt,
    broken_scope: result.brokenScope,
    head_hash: result.headHash,
    cursor: nextCursor,
    verified_at: result.verifiedAt,
  });
}
