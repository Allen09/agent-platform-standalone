import { getDbPool, queryDb } from '@/lib/db';
import type { AuditApi } from '../contracts';
import { newId, sha256, stableStringify, toIso } from '../util';

export type QueryAuditPhase = 'started' | 'finished' | 'denied';

export interface QueryAuditInput {
  tenantId: string;
  queryId: string;
  phase: QueryAuditPhase;
  scenarioKey: string;
  instanceId: string | null;
  runId: string | null;
  datasetKey: string;
  datasetVersion: number;
  actorId: string | null;
  actorRole: string | null;
  orgScope: string[];
  sqlText: string | null;
  sqlDigest: string;
  paramsDigest: string | null;
  planDigest: string | null;
  estScanBytes: number | null;
  actualScanBytes: number | null;
  scanActualSource: string | null;
  rowCount: number | null;
  truncated: boolean;
  decision: 'allowed' | 'denied' | 'failed';
  errorCode: string | null;
  maskedFields: string[];
}

export interface QueryAuditRow extends QueryAuditInput {
  id: string;
  seq: number;
  prevHash: string;
  hash: string;
  createdAt: string;
}

interface QueryAuditDbRow {
  id: string;
  tenant_id: string;
  seq: number | string;
  query_id: string;
  phase: QueryAuditPhase;
  scenario_key: string;
  instance_id: string | null;
  run_id: string | null;
  dataset_key: string;
  dataset_version: number | string;
  actor_id: string | null;
  actor_role: string | null;
  org_scope: unknown;
  sql_text: string | null;
  sql_digest: string;
  params_digest: string | null;
  plan_digest: string | null;
  est_scan_bytes: number | string | null;
  actual_scan_bytes: number | string | null;
  scan_actual_source: string | null;
  row_count: number | string | null;
  truncated: boolean;
  decision: 'allowed' | 'denied' | 'failed';
  error_code: string | null;
  masked_fields: unknown;
  prev_hash: string;
  hash: string;
  created_at: Date | string;
}

function hashInput(row: Omit<QueryAuditRow, 'hash' | 'prevHash'> & { prevHash: string }): string {
  return sha256(
    stableStringify({
      id: row.id,
      tenantId: row.tenantId,
      seq: row.seq,
      queryId: row.queryId,
      phase: row.phase,
      scenarioKey: row.scenarioKey,
      instanceId: row.instanceId,
      runId: row.runId,
      datasetKey: row.datasetKey,
      datasetVersion: row.datasetVersion,
      actorId: row.actorId,
      actorRole: row.actorRole,
      orgScope: row.orgScope,
      sqlDigest: row.sqlDigest,
      paramsDigest: row.paramsDigest,
      planDigest: row.planDigest,
      estScanBytes: row.estScanBytes,
      actualScanBytes: row.actualScanBytes,
      scanActualSource: row.scanActualSource,
      rowCount: row.rowCount,
      truncated: row.truncated,
      decision: row.decision,
      errorCode: row.errorCode,
      maskedFields: row.maskedFields,
      prevHash: row.prevHash,
      createdAt: row.createdAt,
    }),
  );
}

function fromDb(row: QueryAuditDbRow): QueryAuditRow {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    seq: Number(row.seq),
    queryId: row.query_id,
    phase: row.phase,
    scenarioKey: row.scenario_key,
    instanceId: row.instance_id,
    runId: row.run_id,
    datasetKey: row.dataset_key,
    datasetVersion: Number(row.dataset_version),
    actorId: row.actor_id,
    actorRole: row.actor_role,
    orgScope: Array.isArray(row.org_scope) ? row.org_scope.map(String) : [],
    sqlText: row.sql_text,
    sqlDigest: row.sql_digest,
    paramsDigest: row.params_digest,
    planDigest: row.plan_digest,
    estScanBytes: row.est_scan_bytes === null ? null : Number(row.est_scan_bytes),
    actualScanBytes: row.actual_scan_bytes === null ? null : Number(row.actual_scan_bytes),
    scanActualSource: row.scan_actual_source,
    rowCount: row.row_count === null ? null : Number(row.row_count),
    truncated: row.truncated,
    decision: row.decision,
    errorCode: row.error_code,
    maskedFields: Array.isArray(row.masked_fields) ? row.masked_fields.map(String) : [],
    prevHash: row.prev_hash,
    hash: row.hash,
    createdAt: toIso(row.created_at),
  };
}

export async function appendQueryAudit(input: QueryAuditInput): Promise<QueryAuditRow> {
  const id = newId('kqa');
  const createdAt = new Date().toISOString();
  const client = await getDbPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext('kernel_query_audit:' || $1))`,
      [input.tenantId],
    );
    const last = await client.query<{ seq: number | string; hash: string }>(
      `SELECT seq, hash FROM kernel_query_audit
       WHERE tenant_id = $1 ORDER BY seq DESC LIMIT 1`,
      [input.tenantId],
    );
    const seq = Number(last.rows[0]?.seq ?? 0) + 1;
    const prevHash = last.rows[0]?.hash ?? 'GENESIS';
    const unsigned: Omit<QueryAuditRow, 'hash'> = {
      ...input,
      id,
      seq,
      prevHash,
      createdAt,
    };
    const hash = hashInput(unsigned);
    await client.query(
      `INSERT INTO kernel_query_audit
         (id, tenant_id, seq, query_id, phase, scenario_key, instance_id, run_id,
          dataset_key, dataset_version, actor_id, actor_role, org_scope, sql_text,
          sql_digest, params_digest, plan_digest, est_scan_bytes, actual_scan_bytes,
          scan_actual_source, row_count, truncated, decision, error_code,
          masked_fields, prev_hash, hash, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,
               $19,$20,$21,$22,$23,$24,$25,$26,$27,$28)`,
      [
        id,
        input.tenantId,
        seq,
        input.queryId,
        input.phase,
        input.scenarioKey,
        input.instanceId,
        input.runId,
        input.datasetKey,
        input.datasetVersion,
        input.actorId,
        input.actorRole,
        JSON.stringify(input.orgScope),
        input.sqlText,
        input.sqlDigest,
        input.paramsDigest,
        input.planDigest,
        input.estScanBytes,
        input.actualScanBytes,
        input.scanActualSource,
        input.rowCount,
        input.truncated,
        input.decision,
        input.errorCode,
        JSON.stringify(input.maskedFields),
        prevHash,
        hash,
        createdAt,
      ],
    );
    await client.query('COMMIT');
    return { ...unsigned, hash };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function anchorQueryAudit(input: {
  audit: AuditApi;
  tenantId: string;
  scenarioKey: string;
  instanceId: string | null;
  runId: string | null;
  mode: 'query' | 'batch';
  firstSeq: number;
  lastSeq: number;
  headHash: string;
  count: number;
  decision: 'allowed' | 'denied' | 'failed';
  datasetKey: string;
  queryId: string;
  actorId: string | null;
  actorRole: string | null;
}): Promise<{ eventId: string; eventSeq: number }> {
  const event = await input.audit.append({
    category: input.decision === 'denied' ? 'denied' : 'decision',
    action: 'data.query_audit_anchored',
    actor: input.actorId ? { id: input.actorId, role: input.actorRole ?? 'viewer' } : null,
    resourceType: 'dataset',
    resourceId: input.datasetKey,
    instanceId: input.instanceId,
    runId: input.runId,
    result: input.decision === 'failed' ? 'failure' : input.decision === 'denied' ? 'denied' : 'success',
    payload: {
      tenant_id: input.tenantId,
      dataset_key: input.datasetKey,
      query_id: input.queryId,
      mode: input.mode,
      query_audit_first_seq: input.firstSeq,
      query_audit_last_seq: input.lastSeq,
      query_audit_head_hash: input.headHash,
      query_audit_count: input.count,
    },
  });
  await queryDb(
    `INSERT INTO kernel_query_audit_anchors
       (id, tenant_id, anchor_event_id, anchor_main_seq, first_seq, last_seq,
        head_hash, mode)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      newId('kqaa'),
      input.tenantId,
      event.id,
      event.seq,
      input.firstSeq,
      input.lastSeq,
      input.headHash,
      input.mode,
    ],
  );
  return { eventId: event.id, eventSeq: event.seq };
}

export interface QueryAuditVerifyResult {
  ok: boolean;
  checked: number;
  firstSeq: number | null;
  lastSeq: number | null;
  headHash: string | null;
  brokenAt: number | null;
  unanchoredRanges: Array<{ firstSeq: number; lastSeq: number }>;
}

export async function verifyTenantQueryAudit(input: {
  tenantId: string;
  fromSeq?: number;
  toSeq?: number;
}): Promise<QueryAuditVerifyResult> {
  const fromSeq = Math.max(1, input.fromSeq ?? 1);
  const { rows } = await queryDb<QueryAuditDbRow>(
    `SELECT * FROM kernel_query_audit
     WHERE tenant_id = $1 AND seq >= $2 AND ($3::bigint IS NULL OR seq <= $3)
     ORDER BY seq ASC`,
    [input.tenantId, fromSeq, input.toSeq ?? null],
  );
  let checked = 0;
  let prevHash = 'GENESIS';
  let brokenAt: number | null = null;
  let headHash: string | null = null;
  let firstSeq: number | null = null;
  let lastSeq: number | null = null;
  for (const row of rows) {
    const mapped = fromDb(row);
    if (firstSeq === null) firstSeq = mapped.seq;
    lastSeq = mapped.seq;
    headHash = mapped.hash;
    const expected = hashInput({
      ...mapped,
      prevHash,
    });
    if (mapped.prevHash !== prevHash || mapped.hash !== expected) {
      brokenAt = mapped.seq;
      break;
    }
    prevHash = mapped.hash;
    checked += 1;
  }

  const unanchoredRanges: Array<{ firstSeq: number; lastSeq: number }> = [];
  if (rows.length > 0) {
    const anchors = await queryDb<{ first_seq: number | string; last_seq: number | string }>(
      `SELECT first_seq, last_seq FROM kernel_query_audit_anchors
       WHERE tenant_id = $1 AND last_seq >= $2
         AND ($3::bigint IS NULL OR first_seq <= $3)
       ORDER BY first_seq ASC`,
      [input.tenantId, firstSeq ?? fromSeq, input.toSeq ?? null],
    );
    const covered = anchors.rows.map((row) => ({
      firstSeq: Number(row.first_seq),
      lastSeq: Number(row.last_seq),
    }));
    let cursor = firstSeq ?? fromSeq;
    for (const range of covered) {
      if (range.firstSeq > cursor) {
        unanchoredRanges.push({ firstSeq: cursor, lastSeq: range.firstSeq - 1 });
      }
      cursor = Math.max(cursor, range.lastSeq + 1);
    }
    if (cursor <= (lastSeq ?? 0)) {
      unanchoredRanges.push({ firstSeq: cursor, lastSeq: lastSeq ?? cursor });
    }
  }

  return {
    ok: brokenAt === null,
    checked,
    firstSeq,
    lastSeq,
    headHash,
    brokenAt,
    unanchoredRanges,
  };
}
