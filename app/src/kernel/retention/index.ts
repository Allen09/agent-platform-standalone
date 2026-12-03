import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { newId, sha256 } from '../util';
import { activeResourceHoldIds, tenantHoldActive } from '../legal-hold';

/**
 * 数据保留（按资源类型配置 + 到期归档/删除）。
 *
 * 资源与源表：
 *   - instances  → kernel_instances（只处理已关闭实例，避免删掉运行中的现场）
 *   - events     → kernel_events（只处理终态事件，pending/claimed 不动）
 *   - jobs       → kernel_jobs（只处理终态任务）
 *   - run_events → kernel_run_events（运行事件 / trace）
 *   - audit      → kernel_audit_events（append-only，归档不删除）
 *   - llm_usage  → llm_usage_logs（LLM 用量与成本）
 *
 * 审计链约束：
 *   审计账本是全局单链，删除任何一行都会让后续 prev_hash 对不上。
 *   因此 audit 的保留动作固定为「归档不删除」：写入区间清单 + 明细副本，
 *   主账本原样保留，`/api/v1/kernel/audit/verify` 在归档后仍能通过。
 *
 * 租户隔离：所有 SQL 都带 tenant_id 条件；一次 run 只处理调用方租户。
 */
export const RETENTION_RESOURCES = [
  'instances',
  'events',
  'jobs',
  'run_events',
  'audit',
  'llm_usage',
  'memories',
  'knowledge_chunks',
  'retrieval_queries',
  'feedback',
  'annotations',
  'badcases',
  'eval_runs',
  'quality_exports',
] as const;

export type RetentionResource = (typeof RETENTION_RESOURCES)[number];

export type RetentionAction = 'archive' | 'delete';

export interface RetentionPolicy {
  resource_type: RetentionResource;
  retain_days: number;
  action: RetentionAction;
  enabled: boolean;
  source: 'default' | 'tenant';
  updated_by: string | null;
  updated_at: Date | string | null;
}

interface DefaultRow {
  resource_type: RetentionResource;
  retain_days: number;
  action: RetentionAction;
}

interface OverrideRow {
  resource_type: RetentionResource;
  retain_days: number;
  action: RetentionAction;
  enabled: boolean;
  updated_by: string | null;
  updated_at: Date | string;
}

export async function listRetentionPolicies(tenantId: string): Promise<RetentionPolicy[]> {
  const [defaults, overrides] = await Promise.all([
    queryDb<DefaultRow>(
      `SELECT resource_type, retain_days, action FROM kernel_retention_defaults`,
    ),
    queryDb<OverrideRow>(
      `SELECT resource_type, retain_days, action, enabled, updated_by, updated_at
       FROM kernel_retention_policies WHERE tenant_id = $1`,
      [tenantId],
    ),
  ]);
  const overrideMap = new Map(overrides.rows.map((row) => [row.resource_type, row]));
  const byResource = new Map<RetentionResource, RetentionPolicy>();
  for (const row of defaults.rows) {
    const override = overrideMap.get(row.resource_type);
    byResource.set(row.resource_type, {
      resource_type: row.resource_type,
      retain_days: override?.retain_days ?? row.retain_days,
      action: override?.action ?? row.action,
      enabled: override?.enabled ?? true,
      source: override ? 'tenant' : 'default',
      updated_by: override?.updated_by ?? null,
      updated_at: override?.updated_at ?? null,
    });
  }
  for (const row of overrides.rows) {
    if (byResource.has(row.resource_type)) continue;
    byResource.set(row.resource_type, {
      resource_type: row.resource_type,
      retain_days: row.retain_days,
      action: row.action,
      enabled: row.enabled,
      source: 'tenant',
      updated_by: row.updated_by,
      updated_at: row.updated_at,
    });
  }
  return RETENTION_RESOURCES.map((resource) => byResource.get(resource)).filter(
    (policy): policy is RetentionPolicy => Boolean(policy),
  );
}

export async function setRetentionPolicy(input: {
  tenantId: string;
  resourceType: RetentionResource;
  retainDays: number;
  action?: RetentionAction;
  enabled?: boolean;
  actorId: string;
}): Promise<RetentionPolicy> {
  if (!RETENTION_RESOURCES.includes(input.resourceType)) {
    throw new KernelError('MANIFEST_INVALID', `不支持的资源类型：${input.resourceType}`);
  }
  if (!Number.isInteger(input.retainDays) || input.retainDays < 1) {
    throw new KernelError('MANIFEST_INVALID', 'retain_days 必须是正整数');
  }
  // 审计账本不能删除：显式把 delete 归一为 archive，避免配置出一个会断链的规则
  const action: RetentionAction =
    input.resourceType === 'audit' ? 'archive' : input.action ?? 'archive';
  if (action !== 'archive' && action !== 'delete') {
    throw new KernelError('MANIFEST_INVALID', 'action 必须是 archive 或 delete');
  }
  const { rows } = await queryDb<OverrideRow>(
    `INSERT INTO kernel_retention_policies
       (tenant_id, resource_type, retain_days, action, enabled, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT (tenant_id, resource_type) DO UPDATE
       SET retain_days = EXCLUDED.retain_days, action = EXCLUDED.action,
           enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING resource_type, retain_days, action, enabled, updated_by, updated_at`,
    [
      input.tenantId,
      input.resourceType,
      input.retainDays,
      action,
      input.enabled ?? true,
      input.actorId,
    ],
  );
  const row = rows[0];
  return {
    resource_type: row.resource_type,
    retain_days: row.retain_days,
    action: row.action,
    enabled: row.enabled,
    source: 'tenant',
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

interface SourceSpec {
  table: string;
  /** 终态过滤：避免把仍在运行的记录归档掉 */
  terminalWhere: string;
  /** 过期判定列 */
  ageColumn: string;
}

const SOURCE_SPECS: Record<Exclude<RetentionResource, 'audit'>, SourceSpec> = {
  instances: {
    table: 'kernel_instances',
    terminalWhere: `closed_at IS NOT NULL`,
    ageColumn: 'closed_at',
  },
  events: {
    table: 'kernel_events',
    terminalWhere: `status IN ('consumed','skipped','dead')`,
    ageColumn: 'created_at',
  },
  jobs: {
    table: 'kernel_jobs',
    terminalWhere: `status IN ('completed','failed','cancelled','dead')`,
    ageColumn: 'created_at',
  },
  run_events: {
    table: 'kernel_run_events',
    terminalWhere: `TRUE`,
    ageColumn: 'created_at',
  },
  llm_usage: {
    table: 'llm_usage_logs',
    terminalWhere: `TRUE`,
    ageColumn: 'created_at',
  },
  memories: {
    table: 'kernel_memories',
    // 已软删的记忆才允许硬删；到期但未软删的由 purgeExpiredMemories 处理
    terminalWhere: `deleted_at IS NOT NULL`,
    ageColumn: 'deleted_at',
  },
  knowledge_chunks: {
    table: 'kernel_knowledge_chunks',
    terminalWhere: `deleted_at IS NOT NULL`,
    ageColumn: 'deleted_at',
  },
  retrieval_queries: {
    table: 'kernel_retrieval_queries',
    terminalWhere: `TRUE`,
    ageColumn: 'created_at',
  },
  feedback: {
    table: 'kernel_feedback',
    terminalWhere: `withdrawn_at IS NOT NULL OR status IN ('resolved','ignored')`,
    ageColumn: 'created_at',
  },
  annotations: {
    table: 'kernel_annotation_tasks',
    terminalWhere: `status IN ('labeled','skipped')`,
    ageColumn: 'created_at',
  },
  badcases: {
    table: 'kernel_badcases',
    terminalWhere: `status IN ('fixed','wontfix')`,
    ageColumn: 'updated_at',
  },
  eval_runs: {
    table: 'kernel_eval_runs',
    terminalWhere: `status IN ('succeeded','failed','cancelled')`,
    ageColumn: 'finished_at',
  },
  quality_exports: {
    table: 'kernel_quality_exports',
    terminalWhere: `TRUE`,
    ageColumn: 'created_at',
  },
};

export interface ResourceRunResult {
  resource_type: RetentionResource;
  action: RetentionAction | 'archive_only';
  cutoff: string;
  scanned: number;
  archived: number;
  /** 该区间已有归档清单（幂等重放），未重复写副本的条数 */
  already_archived?: number;
  deleted: number;
  /** 因法律保留（legal hold）跳过的行数 */
  held?: number;
  /** 本次未处理完的剩余行数（分批执行时 >0） */
  remaining: number;
  skipped_reason?: string;
  /** 该资源执行失败时的错误摘要（失败隔离，不阻断其它资源） */
  error?: string;
}

export interface RetentionRunResult {
  tenant_id: string;
  dry_run: boolean;
  batch_size: number;
  started_at: string;
  finished_at: string;
  /** success=全部资源执行成功；partial=部分资源失败；failed=全部资源失败 */
  status: 'success' | 'partial' | 'failed';
  failed_resources: RetentionResource[];
  resources: ResourceRunResult[];
}

async function countRemaining(
  table: string,
  tenantId: string,
  terminalWhere: string,
  ageColumn: string,
  cutoff: string,
  heldIds: string[] = [],
): Promise<number> {
  const { rows } = await queryDb<{ n: string }>(
    `SELECT COUNT(*) AS n FROM ${table}
     WHERE tenant_id = $1 AND ${ageColumn} IS NOT NULL AND ${ageColumn} < $2 AND ${terminalWhere}
       AND id <> ALL($3::text[])`,
    [tenantId, cutoff, heldIds],
  );
  return Number(rows[0]?.n ?? 0);
}

async function archiveAndDelete(input: {
  spec: SourceSpec;
  resourceType: Exclude<RetentionResource, 'audit'>;
  tenantId: string;
  cutoff: string;
  action: RetentionAction;
  batchSize: number;
  heldIds: string[];
}): Promise<ResourceRunResult> {
  const { spec, resourceType, tenantId, cutoff, action, batchSize, heldIds } = input;
  const { rows } = await queryDb<{ id: string; payload: Record<string, unknown> }>(
    `SELECT t.id, to_jsonb(t) AS payload
     FROM ${spec.table} t
     WHERE t.tenant_id = $1 AND t.${spec.ageColumn} IS NOT NULL AND t.${spec.ageColumn} < $2
       AND ${spec.terminalWhere}
       AND t.id <> ALL($4::text[])
     ORDER BY t.${spec.ageColumn} ASC
     LIMIT $3`,
    [tenantId, cutoff, batchSize, heldIds],
  );

  // 法律保留命中数：本应处理但被冻结的行（不计入 remaining）
  const heldRow = await queryDb<{ n: string }>(
    `SELECT COUNT(*) AS n FROM ${spec.table} t
     WHERE t.tenant_id = $1 AND t.${spec.ageColumn} IS NOT NULL AND t.${spec.ageColumn} < $2
       AND ${spec.terminalWhere} AND t.id = ANY($3::text[])`,
    [tenantId, cutoff, heldIds],
  );

  let archived = 0;
  let alreadyArchived = 0;
  let deletableIds: string[] = rows.map((row) => row.id);
  if (action === 'archive') {
    for (const row of rows) {
      // 归档 id 由 (租户, 资源, 源 id) 决定：同一行重试/并发时只会有一条归档副本。
      const archiveId = `kra_${sha256(`${tenantId}|${resourceType}|${row.id}`).slice(0, 22)}`;
      const inserted = await queryDb(
        `INSERT INTO kernel_retention_archive
           (id, tenant_id, resource_type, source_id, payload)
         VALUES ($1,$2,$3,$4,$5::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [archiveId, tenantId, resourceType, row.id, JSON.stringify(row.payload)],
      );
      archived += inserted.rowCount;
    }
    // 只删除归档区已确认存在的行：归档写入失败/未落盘的部分留在原表，下一轮重试。
    // 这样即使进程在「写归档」和「删原表」之间中断，也不会丢数据。
    const confirmed = await queryDb<{ source_id: string }>(
      `SELECT source_id FROM kernel_retention_archive
       WHERE tenant_id = $1 AND resource_type = $2 AND source_id = ANY($3::text[])`,
      [tenantId, resourceType, rows.map((row) => row.id)],
    );
    deletableIds = confirmed.rows.map((row) => row.source_id);
    alreadyArchived = rows.length - archived;
  }

  let deleted = 0;
  if (deletableIds.length > 0) {
    const removed = await queryDb(
      `DELETE FROM ${spec.table} WHERE tenant_id = $1 AND id = ANY($2::text[])`,
      [tenantId, deletableIds],
    );
    deleted = removed.rowCount;
  }

  const remaining = await countRemaining(
    spec.table,
    tenantId,
    spec.terminalWhere,
    spec.ageColumn,
    cutoff,
    heldIds,
  );
  return {
    resource_type: resourceType,
    action,
    cutoff,
    scanned: rows.length,
    archived,
    ...(action === 'archive' ? { already_archived: alreadyArchived } : {}),
    deleted,
    held: Number(heldRow.rows[0]?.n ?? 0),
    remaining,
  };
}

/**
 * 审计归档：只写清单 + 明细副本，绝不删除主账本。
 * 清单里保留区间首尾 hash 与首条 prev_hash，外部审计方可据此离线核对。
 */
async function archiveAudit(input: {
  tenantId: string;
  cutoff: string;
  batchSize: number;
  heldIds: string[];
}): Promise<ResourceRunResult> {
  const { tenantId, cutoff, batchSize, heldIds } = input;
  const { rows } = await queryDb<{
    seq: string | number;
    payload: Record<string, unknown>;
    prev_hash: string | null;
    hash: string;
  }>(
    `SELECT seq, to_jsonb(t) AS payload, prev_hash, hash
     FROM kernel_audit_events t
     WHERE tenant_id = $1 AND created_at < $2
       AND id <> ALL($4::text[])
       AND NOT EXISTS (
         SELECT 1 FROM kernel_audit_archive_events a WHERE a.seq = t.seq
       )
     ORDER BY seq ASC
     LIMIT $3`,
    [tenantId, cutoff, batchSize, heldIds],
  );

  const heldRow = await queryDb<{ n: string }>(
    `SELECT COUNT(*) AS n FROM kernel_audit_events t
     WHERE tenant_id = $1 AND created_at < $2 AND id = ANY($3::text[])`,
    [tenantId, cutoff, heldIds],
  );
  const held = Number(heldRow.rows[0]?.n ?? 0);

  if (rows.length === 0) {
    return {
      resource_type: 'audit',
      action: 'archive_only',
      cutoff,
      scanned: 0,
      archived: 0,
      deleted: 0,
      held,
      remaining: 0,
    };
  }

  const fromSeq = Number(rows[0].seq);
  const toSeq = Number(rows[rows.length - 1].seq);
  const existing = await queryDb<{ id: string }>(
    `SELECT id FROM kernel_audit_archives
     WHERE tenant_id = $1 AND from_seq = $2 AND to_seq = $3 AND row_count = $4
     LIMIT 1`,
    [tenantId, fromSeq, toSeq, rows.length],
  );

  let archived = 0;
  let alreadyArchived = 0;
  if (existing.rows[0]) {
    // 同一区间已归档过：不重复写清单，但如实报告“这些行已被覆盖”
    alreadyArchived = rows.length;
  } else {
    const archiveId = newId('kaa');
    await queryDb(
      `INSERT INTO kernel_audit_archives
         (id, tenant_id, from_seq, to_seq, row_count, first_prev_hash, first_hash, last_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        archiveId,
        tenantId,
        fromSeq,
        toSeq,
        rows.length,
        rows[0].prev_hash,
        rows[0].hash,
        rows[rows.length - 1].hash,
      ],
    );
    for (const row of rows) {
      await queryDb(
        `INSERT INTO kernel_audit_archive_events (archive_id, seq, payload)
         VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING`,
        [archiveId, Number(row.seq), JSON.stringify(row.payload)],
      );
    }
    archived = rows.length;
  }

  const remainingRow = await queryDb<{ n: string }>(
    `SELECT COUNT(*) AS n FROM kernel_audit_events t
     WHERE tenant_id = $1 AND created_at < $2
       AND id <> ALL($3::text[])
       AND NOT EXISTS (
         SELECT 1 FROM kernel_audit_archive_events a WHERE a.seq = t.seq
       )`,
    [tenantId, cutoff, heldIds],
  );
  const remaining = Number(remainingRow.rows[0]?.n ?? 0);
  return {
    resource_type: 'audit',
    action: 'archive_only',
    cutoff,
    scanned: rows.length,
    archived,
    already_archived: alreadyArchived,
    deleted: 0,
    held,
    remaining,
  };
}

/**
 * 执行一次保留策略（按租户）。
 *
 * 分批：每次每种资源最多处理 batch_size 行，remaining>0 表示还需再次执行。
 * 执行过程写一条 `retention.executed` 审计，包含每种资源的计数与截止时间。
 */
export async function runRetention(input: {
  tenantId: string;
  actor: { id: string; role: string };
  dryRun?: boolean;
  batchSize?: number;
  /** 运维补跑：显式指定截止时间（必须 <= 当前时间 + 1 天），用于历史数据回填 */
  cutoffOverride?: string | null;
  /** 触发来源：手工接口 / 定时调度（写入审计，便于区分自动归档与补跑） */
  source?: 'manual' | 'schedule';
}): Promise<RetentionRunResult> {
  const batchSize = Math.max(1, Math.min(input.batchSize ?? 200, 2000));
  let overrideCutoff: string | null = null;
  if (input.cutoffOverride) {
    const parsed = new Date(input.cutoffOverride);
    if (Number.isNaN(parsed.getTime())) {
      throw new KernelError('MANIFEST_INVALID', 'cutoff 必须是合法的 ISO 时间');
    }
    if (parsed.getTime() > Date.now() + 24 * 3600 * 1000) {
      throw new KernelError('MANIFEST_INVALID', 'cutoff 不能超过当前时间 1 天');
    }
    overrideCutoff = parsed.toISOString();
  }
  const startedAt = new Date().toISOString();
  const policies = await listRetentionPolicies(input.tenantId);
  const results: ResourceRunResult[] = [];
  // 租户级法律保留：整租户冻结，任何资源都不归档/不删除
  const tenantHeld = await tenantHoldActive(input.tenantId);

  for (const policy of policies) {
    const effectiveAction = policy.resource_type === 'audit' ? 'archive_only' : policy.action;
    // 法律保留优先于 enabled 判断：被 hold 的租户/资源一律冻结
    if (tenantHeld) {
      results.push({
        resource_type: policy.resource_type,
        action: effectiveAction,
        cutoff: '',
        scanned: 0,
        archived: 0,
        deleted: 0,
        held: 0,
        remaining: 0,
        skipped_reason: 'legal_hold',
      });
      continue;
    }
    if (!policy.enabled) {
      results.push({
        resource_type: policy.resource_type,
        action: effectiveAction,
        cutoff: '',
        scanned: 0,
        archived: 0,
        deleted: 0,
        remaining: 0,
        skipped_reason: 'disabled',
      });
      continue;
    }

    // 逐资源隔离：某个资源失败（表缺失/锁冲突/数据异常）只标记该项失败，
    // 其余资源继续执行，并且仍然写审计，下一轮调度会继续重试失败资源。
    try {
      const heldIds = await activeResourceHoldIds(input.tenantId, policy.resource_type);
      const cutoff =
        overrideCutoff ??
        new Date(Date.now() - policy.retain_days * 24 * 3600 * 1000).toISOString();

      if (input.dryRun) {
        if (policy.resource_type === 'audit') {
          const remaining = await countRemaining(
            'kernel_audit_events',
            input.tenantId,
            'TRUE',
            'created_at',
            cutoff,
            heldIds,
          );
          results.push({
            resource_type: 'audit',
            action: 'archive_only',
            cutoff,
            scanned: 0,
            archived: 0,
            deleted: 0,
            held: heldIds.length,
            remaining,
            skipped_reason: 'dry_run',
          });
        } else {
          const spec = SOURCE_SPECS[policy.resource_type];
          const remaining = await countRemaining(
            spec.table,
            input.tenantId,
            spec.terminalWhere,
            spec.ageColumn,
            cutoff,
            heldIds,
          );
          results.push({
            resource_type: policy.resource_type,
            action: policy.action,
            cutoff,
            scanned: 0,
            archived: 0,
            deleted: 0,
            held: heldIds.length,
            remaining,
            skipped_reason: 'dry_run',
          });
        }
        continue;
      }

      if (policy.resource_type === 'audit') {
        results.push(
          await archiveAudit({ tenantId: input.tenantId, cutoff, batchSize, heldIds }),
        );
      } else {
        results.push(
          await archiveAndDelete({
            spec: SOURCE_SPECS[policy.resource_type],
            resourceType: policy.resource_type,
            tenantId: input.tenantId,
            cutoff,
            action: policy.action,
            batchSize,
            heldIds,
          }),
        );
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[retention] ${input.tenantId}/${policy.resource_type} 执行失败：`,
        message,
      );
      results.push({
        resource_type: policy.resource_type,
        action: effectiveAction,
        cutoff: '',
        scanned: 0,
        archived: 0,
        deleted: 0,
        held: 0,
        remaining: 0,
        skipped_reason: 'failed',
        error: message.slice(0, 500),
      });
    }
  }

  const finishedAt = new Date().toISOString();
  const failedResources = results
    .filter((item) => item.skipped_reason === 'failed')
    .map((item) => item.resource_type);
  const status: RetentionRunResult['status'] =
    failedResources.length === 0
      ? 'success'
      : failedResources.length === results.length
        ? 'failed'
        : 'partial';
  const result: RetentionRunResult = {
    tenant_id: input.tenantId,
    dry_run: Boolean(input.dryRun),
    batch_size: batchSize,
    started_at: startedAt,
    finished_at: finishedAt,
    status,
    failed_resources: failedResources,
    resources: results,
  };

  await createAuditApi({ scenarioKey: 'kernel.retention', tenantId: input.tenantId }).append({
    category: 'state_changed',
    action: 'retention.executed',
    actor: { id: input.actor.id, role: input.actor.role },
    resourceType: 'kernel_retention_run',
    resourceId: input.tenantId,
    payload: {
      source: input.source ?? 'manual',
      status,
      dry_run: result.dry_run,
      batch_size: batchSize,
      cutoff_override: overrideCutoff,
      legal_hold: tenantHeld,
      failed_resources: failedResources,
      resources: results.map((item) => ({
        resource_type: item.resource_type,
        action: item.action,
        scanned: item.scanned,
        archived: item.archived,
        already_archived: item.already_archived ?? 0,
        deleted: item.deleted,
        held: item.held ?? 0,
        remaining: item.remaining,
        skipped_reason: item.skipped_reason ?? null,
        error: item.error ?? null,
      })),
      audit_chain_preserved: true,
    },
  });

  return result;
}
