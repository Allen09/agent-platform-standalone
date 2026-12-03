import { sanitizeAuditDetail } from '@/lib/audit';
import { getDbPool, queryDb } from '@/lib/db';
import type {
  AuditApi,
  AuditAppendInput,
  AuditAppendResult,
  AuditVerifyResult,
} from '../contracts';
import { KernelError } from '../errors';
import { newId, sha256, stableStringify, toIso } from '../util';

const GENESIS_HASH = '0'.repeat(64);

interface AuditRow {
  id: string;
  seq: string | number;
  tenant_id: string;
  scenario_key: string;
  category: string;
  action: string;
  actor_id: string | null;
  actor_role: string | null;
  resource_type: string | null;
  resource_id: string | null;
  instance_id: string | null;
  run_id: string | null;
  result: string;
  payload: Record<string, unknown> | null;
  prev_hash: string | null;
  hash: string;
  created_at: Date | string;
}

export interface TenantAuditVerifyResult {
  tenantId: string;
  fromSeq: number;
  toSeq: number | null;
  /** 全局哈希链在区间内是否完整（分页时为「本次已处理分段 + 之前分段」的累计结论） */
  ok: boolean;
  /** 本租户在区间内被校验的条数 */
  checked: number;
  /** 区间内实际参与重算的总条数（含其它租户，仅用于自证链连续） */
  checkedAll: number;
  firstSeq: number | null;
  lastSeq: number | null;
  /** 断链位置（全局 seq）；无断链为 null */
  brokenAt: number | null;
  /** 断链行是否属于本租户 */
  brokenScope: 'tenant' | 'other_tenant' | null;
  /** 本租户区间内最后一条的 hash（外部审计方留档用） */
  headHash: string | null;
  verifiedAt: string;
  /** 是否已校验到区间末尾 */
  complete: boolean;
  /** 下一页的起点（seq）；complete=true 时为 null */
  nextFromSeq: number | null;
  /** 全局链尾 hash（下一页续算的锚点） */
  anchorHash: string | null;
  /** 本页实际校验的全局行数 */
  pageRows: number;
}

/** 分页续算令牌：把累计结论一起签进去，避免客户端自己拼总判定时算错 */
export interface AuditVerifyCursorState {
  v: 1;
  tenantId: string;
  fromSeq: number;
  toSeq: number | null;
  anchorHash: string;
  ok: boolean;
  checked: number;
  checkedAll: number;
  pages: number;
  firstSeq: number | null;
  lastSeq: number | null;
  headHash: string | null;
  brokenAt: number | null;
  brokenScope: 'tenant' | 'other_tenant' | null;
}

export function encodeAuditVerifyCursor(state: AuditVerifyCursorState): string {
  return Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
}

export function decodeAuditVerifyCursor(token: string): AuditVerifyCursorState | null {
  try {
    const raw = Buffer.from(token, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.v !== 1 || typeof parsed.tenantId !== 'string') return null;
    if (typeof parsed.fromSeq !== 'number' || typeof parsed.ok !== 'boolean') return null;
    if (typeof parsed.anchorHash !== 'string' || typeof parsed.checked !== 'number') return null;
    return parsed as unknown as AuditVerifyCursorState;
  } catch {
    return null;
  }
}

export const AUDIT_GENESIS_HASH = GENESIS_HASH;

/** 审计行哈希的规范输入（导出/校验共用，避免两套口径漂移） */
export function hashAuditRow(row: {
  id: string;
  scenario_key: string;
  category: string;
  action: string;
  actor_id: string | null;
  actor_role: string | null;
  resource_type: string | null;
  resource_id: string | null;
  instance_id: string | null;
  run_id: string | null;
  result: string;
  payload: Record<string, unknown> | null;
  prev_hash: string | null;
  created_at: string;
}): string {
  return sha256(stableStringify(row));
}

export interface DeniedAuditInput {
  action: string;
  actor?: { id: string; role: string } | null;
  resourceType?: string | null;
  resourceId?: string | null;
  instanceId?: string | null;
  runId?: string | null;
  reason: string;
  payload?: Record<string, unknown>;
}

/** 统一的拒绝审计事件：category/result 固定为 denied，reason 必填 */
export function buildDeniedAudit(input: DeniedAuditInput): AuditAppendInput {
  return {
    category: 'denied',
    action: input.action,
    actor: input.actor ?? null,
    resourceType: input.resourceType ?? null,
    resourceId: input.resourceId ?? null,
    instanceId: input.instanceId ?? null,
    runId: input.runId ?? null,
    result: 'denied',
    payload: { reason: input.reason, ...(input.payload ?? {}) },
  };
}

/**
 * 审计账本（append-only + 哈希链）+ 旧 audit_logs 双写。
 *
 * - 追加在单事务内用 advisory lock 串行化，保证 seq / prev_hash 严格相邻；
 * - UPDATE / DELETE 由数据库 RULE 置空操作，应用层也没有修改入口；
 * - 旧表写入失败不回滚新账本（新表是事实源），但把 legacyWritten=false 如实返回。
 */
export function createAuditApi(input: { scenarioKey: string; tenantId?: string }): AuditApi {
  const { scenarioKey } = input;
  const tenantId = input.tenantId ?? 't-default';

  return {
    async append(event: AuditAppendInput): Promise<AuditAppendResult> {
      const id = newId('kae');
      const createdAt = new Date().toISOString();
      const payload = (sanitizeAuditDetail(event.payload ?? null) as Record<string, unknown> | null) ?? null;
      const result = event.result ?? 'success';

      const client = await getDbPool().connect();
      let seq = 0;
      let hash = '';
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('kernel_audit_events'))`);
        const prev = await client.query<{ hash: string }>(
          `SELECT hash FROM kernel_audit_events ORDER BY seq DESC LIMIT 1`,
        );
        const prevHash = prev.rows[0]?.hash ?? GENESIS_HASH;
        const base = {
          id,
          scenario_key: scenarioKey,
          category: event.category,
          action: event.action,
          actor_id: event.actor?.id ?? null,
          actor_role: event.actor?.role ?? null,
          resource_type: event.resourceType ?? null,
          resource_id: event.resourceId ?? null,
          instance_id: event.instanceId ?? null,
          run_id: event.runId ?? null,
          result,
          payload,
          prev_hash: prevHash,
          created_at: createdAt,
        };
        hash = hashAuditRow(base);
        const inserted = await client.query<{ seq: string }>(
          `INSERT INTO kernel_audit_events (
             id, tenant_id, scenario_key, category, action, actor_id, actor_role,
             resource_type, resource_id, instance_id, run_id, result, payload,
             prev_hash, hash, created_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)
           RETURNING seq`,
          [
            id,
            tenantId,
            scenarioKey,
            event.category,
            event.action,
            event.actor?.id ?? null,
            event.actor?.role ?? null,
            event.resourceType ?? null,
            event.resourceId ?? null,
            event.instanceId ?? null,
            event.runId ?? null,
            result,
            payload ? JSON.stringify(payload) : null,
            prevHash,
            hash,
            createdAt,
          ],
        );
        seq = Number(inserted.rows[0].seq);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new KernelError('KERNEL_DB_ERROR', '写入审计事件失败', { cause: err, details: { action: event.action } });
      } finally {
        client.release();
      }

      // 旧表双写：保留现有审计查询界面与既有习惯，不改旧表结构
      let legacyWritten = false;
      try {
        const detail = {
          kernel_event_id: id,
          kernel_seq: seq,
          category: event.category,
          scenario_key: scenarioKey,
          instance_id: event.instanceId ?? null,
          run_id: event.runId ?? null,
          hash,
          payload: sanitizeAuditDetail(event.payload ?? null),
        };
        await queryDb(
          `INSERT INTO public.audit_logs
             (ts, actor_id, actor_role, action, resource_type, resource_id, result, detail)
           VALUES (NOW(), $1, $2, $3, $4, $5, $6, $7::jsonb)`,
          [
            event.actor?.id ?? null,
            event.actor?.role ?? null,
            event.action,
            event.resourceType ?? null,
            event.resourceId ?? null,
            result === 'denied' ? 'failure' : result,
            JSON.stringify(detail),
          ],
        );
        legacyWritten = true;
      } catch (err) {
        console.warn(
          '[kernel/audit] legacy audit_logs write failed:',
          err instanceof Error ? err.message : String(err),
        );
      }

      return { id, seq, hash, legacyWritten };
    },

    async verify(fromSeq = 0): Promise<AuditVerifyResult> {
      const { rows } = await queryDb<AuditRow>(
        `SELECT id, seq, scenario_key, category, action, actor_id, actor_role,
                resource_type, resource_id, instance_id, run_id, result, payload,
                prev_hash, hash, created_at
         FROM kernel_audit_events
         WHERE seq > $1
         ORDER BY seq ASC`,
        [fromSeq],
      );
      let previous = GENESIS_HASH;
      if (rows.length > 0 && Number(rows[0].seq) > 1) {
        // 从中间开始校验时，先取上一条的 hash 作为链头
        const before = await queryDb<{ hash: string }>(
          `SELECT hash FROM kernel_audit_events WHERE seq < $1 ORDER BY seq DESC LIMIT 1`,
          [Number(rows[0].seq)],
        );
        previous = before.rows[0]?.hash ?? GENESIS_HASH;
      }
      for (const row of rows) {
        const expected = hashAuditRow({
          id: row.id,
          scenario_key: row.scenario_key,
          category: row.category,
          action: row.action,
          actor_id: row.actor_id,
          actor_role: row.actor_role,
          resource_type: row.resource_type,
          resource_id: row.resource_id,
          instance_id: row.instance_id,
          run_id: row.run_id,
          result: row.result,
          payload: row.payload,
          prev_hash: row.prev_hash,
          created_at: toIso(row.created_at),
        });
        if (row.prev_hash !== previous || row.hash !== expected) {
          return { ok: false, checked: rows.length, brokenAt: Number(row.seq) };
        }
        previous = row.hash;
      }
      return { ok: true, checked: rows.length };
    },
  };
}

/**
 * 按租户 + seq 区间校验审计哈希链（对外自证完整性的唯一入口）。
 *
 * 审计链是全局单链（seq 全局递增、prev_hash 指向全局上一条），租户是行上属性。
 * 因此校验分两层：
 *   1) 链层：把区间内所有行按 seq 重算 hash 并核对 prev_hash（不区分租户）；
 *   2) 视图层：只统计与断链定位，对外只暴露本租户的条数与断链归属。
 *
 * 返回结果可直接交给外部审计方：区间、条数、断链位置、本租户链尾 hash。
 * 越租户由路由层拒绝；本函数不做租户校验之外的可见性判定。
 */
export async function verifyTenantAuditChain(input: {
  tenantId: string;
  fromSeq?: number;
  toSeq?: number | null;
  /** 单页最大全局行数；缺省 null = 一次校验完（兼容旧调用） */
  pageSize?: number | null;
  /** 续算：上一页返回的全局链尾 hash */
  expectedPrevHash?: string | null;
  /** 续算：上一页返回的累计结论（含已校验条数、已发现断链） */
  cursor?: AuditVerifyCursorState | null;
}): Promise<TenantAuditVerifyResult> {
  const tenantId = input.tenantId;
  const cursor = input.cursor ?? null;
  const fromSeq = Math.max(0, Math.trunc(cursor?.fromSeq ?? input.fromSeq ?? 0));
  const toSeqRaw = cursor ? cursor.toSeq : input.toSeq;
  const toSeq = toSeqRaw === undefined || toSeqRaw === null ? null : Math.trunc(toSeqRaw);
  const pageSize =
    input.pageSize === undefined || input.pageSize === null
      ? null
      : Math.max(1, Math.trunc(input.pageSize));

  const { rows } = await queryDb<AuditRow>(
    `SELECT id, seq, tenant_id, scenario_key, category, action, actor_id, actor_role,
            resource_type, resource_id, instance_id, run_id, result, payload,
            prev_hash, hash, created_at
     FROM kernel_audit_events
     WHERE seq > $1 AND ($2::bigint IS NULL OR seq <= $2::bigint)
     ORDER BY seq ASC
     ${pageSize === null ? '' : 'LIMIT $3'}`,
    pageSize === null ? [fromSeq, toSeq] : [fromSeq, toSeq, pageSize + 1],
  );

  const hasMore = pageSize !== null && rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;

  let previous = input.expectedPrevHash ?? cursor?.anchorHash ?? GENESIS_HASH;
  if (!input.expectedPrevHash && !cursor && page.length > 0 && Number(page[0].seq) > 1) {
    const before = await queryDb<{ hash: string }>(
      `SELECT hash FROM kernel_audit_events WHERE seq < $1 ORDER BY seq DESC LIMIT 1`,
      [Number(page[0].seq)],
    );
    previous = before.rows[0]?.hash ?? GENESIS_HASH;
  }

  let brokenAt: number | null = cursor?.brokenAt ?? null;
  let brokenScope: 'tenant' | 'other_tenant' | null = cursor?.brokenScope ?? null;
  // 上一页已经发现断链：不再继续，累计结论保持 false
  if (brokenAt === null) {
    for (const row of page) {
      const expected = hashAuditRow({
        id: row.id,
        scenario_key: row.scenario_key,
        category: row.category,
        action: row.action,
        actor_id: row.actor_id,
        actor_role: row.actor_role,
        resource_type: row.resource_type,
        resource_id: row.resource_id,
        instance_id: row.instance_id,
        run_id: row.run_id,
        result: row.result,
        payload: row.payload,
        prev_hash: row.prev_hash,
        created_at: toIso(row.created_at),
      });
      if (row.prev_hash !== previous || row.hash !== expected) {
        brokenAt = Number(row.seq);
        brokenScope = row.tenant_id === tenantId ? 'tenant' : 'other_tenant';
        break;
      }
      previous = row.hash;
    }
  }

  const tenantRows = page.filter((row) => row.tenant_id === tenantId);
  const checked =
    (cursor?.checked ?? 0) + tenantRows.length;
  const checkedAll = (cursor?.checkedAll ?? 0) + page.length;
  const firstSeq =
    cursor?.firstSeq ?? (tenantRows.length > 0 ? Number(tenantRows[0].seq) : null);
  const lastSeq =
    tenantRows.length > 0
      ? Number(tenantRows[tenantRows.length - 1].seq)
      : cursor?.lastSeq ?? null;
  const headHash =
    tenantRows.length > 0
      ? tenantRows[tenantRows.length - 1].hash
      : cursor?.headHash ?? null;
  const ok = brokenAt === null;
  const complete = ok && !hasMore;

  return {
    tenantId,
    fromSeq,
    toSeq,
    ok,
    checked,
    checkedAll,
    firstSeq,
    lastSeq,
    brokenAt,
    brokenScope,
    headHash,
    verifiedAt: new Date().toISOString(),
    complete,
    nextFromSeq: complete || page.length === 0 ? null : Number(page[page.length - 1].seq),
    anchorHash: page.length > 0 ? page[page.length - 1].hash : previous,
    pageRows: page.length,
  };
}
