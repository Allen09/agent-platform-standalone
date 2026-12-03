/**
 * P2.1 长期记忆（MemoryStore）。
 *
 * 设计要点：
 *   - 作用域 user / session / org / scenario，召回 SQL 先做作用域过滤（fail-closed）；
 *   - 写入前过 P1.2 输出过滤：命中高危密钥模式直接拒绝，PII 按默认规则脱敏；
 *   - content_hash 去重（同租户同用户同内容只保留一行，重复写入刷新 updated_at）；
 *   - expires_at TTL 到期后不参与召回，由清理任务软删；
 *   - 删除走软删 + 审计，法律保留命中时拒绝删除。
 *
 * 审计只记 id/scope/kind/sensitivity 等元数据，不记 content。
 */
import { queryDb } from '@/lib/db';
import { createAuditApi, buildDeniedAudit } from '../audit';
import { KernelError } from '../errors';
import { newId } from '../util';
import { filterOutput } from '../security';
import { isResourceHeld } from '../legal-hold';
import { sensitivityRank, type Sensitivity } from '../retrieval/access';
import { buildSearchText, estimateTokens, hashText, normalizeText } from '../retrieval/text';

export const MEMORY_SCOPES = ['user', 'session', 'org', 'scenario'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

export const MEMORY_KINDS = ['fact', 'preference', 'task', 'summary'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_SOURCES = ['manual', 'chat', 'proposal', 'job'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

/** 按 kind 的默认 TTL（天）；null 表示不过期 */
const KIND_TTL: Record<MemoryKind, number | null> = {
  fact: 365,
  preference: null,
  task: 90,
  summary: 180,
};

const MAX_CONTENT_CHARS = 8000;

export interface MemoryRecord {
  id: string;
  tenant_id: string;
  user_id: string | null;
  org_id: string | null;
  scope: MemoryScope;
  scope_key: string | null;
  kind: MemoryKind;
  content: string;
  structured: Record<string, unknown> | null;
  source: MemorySource;
  source_ref: string | null;
  confidence: number;
  sensitivity: Sensitivity;
  content_hash: string;
  expires_at: string | null;
  deleted_at: string | null;
  superseded_by: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface MemoryRow {
  id: string;
  tenant_id: string;
  user_id: string | null;
  org_id: string | null;
  scope: string;
  scope_key: string | null;
  kind: string;
  content: string;
  structured: Record<string, unknown> | null;
  source: string;
  source_ref: string | null;
  confidence: number | string;
  sensitivity: string;
  content_hash: string;
  search_text: string;
  embedding: number[] | null;
  embedding_model: string | null;
  embedding_dim: number | null;
  expires_at: Date | string | null;
  deleted_at: Date | string | null;
  superseded_by: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  rank?: number | string;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toRecord(row: MemoryRow): MemoryRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    user_id: row.user_id,
    org_id: row.org_id,
    scope: row.scope as MemoryScope,
    scope_key: row.scope_key,
    kind: row.kind as MemoryKind,
    content: row.content,
    structured: row.structured ?? null,
    source: row.source as MemorySource,
    source_ref: row.source_ref,
    confidence: Number(row.confidence ?? 0),
    sensitivity: row.sensitivity as Sensitivity,
    content_hash: row.content_hash,
    expires_at: iso(row.expires_at),
    deleted_at: iso(row.deleted_at),
    superseded_by: row.superseded_by,
    created_by: row.created_by,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

function assertScope(scope: unknown): MemoryScope {
  if (typeof scope === 'string' && (MEMORY_SCOPES as readonly string[]).includes(scope)) {
    return scope as MemoryScope;
  }
  throw new KernelError('TOOL_INPUT_INVALID', `不支持的记忆作用域：${String(scope)}`);
}

function assertKind(kind: unknown): MemoryKind {
  if (typeof kind === 'string' && (MEMORY_KINDS as readonly string[]).includes(kind)) {
    return kind as MemoryKind;
  }
  throw new KernelError('TOOL_INPUT_INVALID', `不支持的记忆类型：${String(kind)}`);
}

function assertSource(source: unknown): MemorySource {
  if (typeof source === 'string' && (MEMORY_SOURCES as readonly string[]).includes(source)) {
    return source as MemorySource;
  }
  throw new KernelError('TOOL_INPUT_INVALID', `不支持的记忆来源：${String(source)}`);
}

/** 写入前安全处理：高危拒绝、PII 脱敏 */
function guardContent(content: string, tenantId: string): string {
  const filtered = filterOutput(content, {
    tenantId,
    maxChars: MAX_CONTENT_CHARS,
    blockOnHigh: true,
  });
  if (filtered.blocked) {
    throw new KernelError('OUTPUT_BLOCKED', '记忆内容疑似包含敏感凭据，已拒绝写入');
  }
  return filtered.text;
}

async function auditMemory(
  tenantId: string,
  action: string,
  actorId: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await createAuditApi({ scenarioKey: 'kernel.memory', tenantId }).append({
      category: 'state_changed',
      action,
      resourceType: 'kernel_memory',
      resourceId: String(payload.id ?? ''),
      payload: { ...payload, actor_id: actorId },
    });
  } catch (err) {
    console.warn('[memory] audit failed:', action, err instanceof Error ? err.message : err);
  }
}

async function auditMemoryDenied(
  tenantId: string,
  action: string,
  actorId: string | null,
  actorRole: string | undefined,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await createAuditApi({ scenarioKey: 'kernel.memory', tenantId }).append(
      buildDeniedAudit({
        action,
        actor: actorId ? { id: actorId, role: actorRole ?? 'unknown' } : null,
        resourceType: 'kernel_memory',
        resourceId: String(payload.id ?? ''),
        reason: String(payload.reason ?? 'denied'),
        payload: { ...payload, actor_id: actorId },
      }),
    );
  } catch (err) {
    console.warn('[memory] denied audit failed:', action, err instanceof Error ? err.message : err);
  }
}

export interface CreateMemoryInput {
  tenantId: string;
  userId?: string | null;
  orgId?: string | null;
  scope?: MemoryScope;
  scopeKey?: string | null;
  kind?: MemoryKind;
  content: string;
  structured?: Record<string, unknown> | null;
  source?: MemorySource;
  sourceRef?: string | null;
  confidence?: number;
  sensitivity?: Sensitivity;
  /** undefined 用 kind 默认；null/0 表示不过期 */
  ttlDays?: number | null;
  actorId?: string | null;
}

/** 显式写入（用户/提议/工具），返回落库记录；重复内容只刷新 updated_at */
export async function createMemory(input: CreateMemoryInput): Promise<MemoryRecord> {
  const scope = assertScope(input.scope ?? 'user');
  const kind = assertKind(input.kind ?? 'fact');
  const source = assertSource(input.source ?? 'manual');
  const content = normalizeText(input.content);
  if (!content) throw new KernelError('TOOL_INPUT_INVALID', '记忆内容不能为空');
  if (content.length > MAX_CONTENT_CHARS) {
    throw new KernelError('TOOL_INPUT_INVALID', `记忆内容不能超过 ${MAX_CONTENT_CHARS} 字符`);
  }

  const userId = input.userId ?? input.actorId ?? null;
  if (scope === 'user' && !userId) {
    throw new KernelError('TOOL_INPUT_INVALID', 'user 作用域的记忆必须指定 user_id');
  }
  if ((scope === 'session' || scope === 'scenario') && !input.scopeKey) {
    throw new KernelError('TOOL_INPUT_INVALID', `${scope} 作用域的记忆必须指定 scope_key`);
  }

  const sensitivity = (input.sensitivity ?? 'internal') as Sensitivity;
  if (!['public', 'internal', 'confidential', 'restricted'].includes(sensitivity)) {
    throw new KernelError('TOOL_INPUT_INVALID', `不支持的敏感级别：${String(sensitivity)}`);
  }

  const safeContent = guardContent(content, input.tenantId);
  const contentHash = hashText(safeContent);
  const searchText = buildSearchText(safeContent);
  const confidence = Math.min(1, Math.max(0, Number(input.confidence ?? 1)));
  const ttlDays = input.ttlDays === undefined ? KIND_TTL[kind] : input.ttlDays;
  const expiresAt =
    ttlDays === null || ttlDays === 0
      ? null
      : new Date(Date.now() + Math.max(1, Number(ttlDays)) * 24 * 60 * 60 * 1000);

  const inserted = await queryDb<MemoryRow>(
    `INSERT INTO kernel_memories
       (id, tenant_id, user_id, org_id, scope, scope_key, kind, content, structured,
        source, source_ref, confidence, sensitivity, content_hash, search_text, expires_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17)
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [
      newId('mem'),
      input.tenantId,
      userId,
      input.orgId ?? null,
      scope,
      input.scopeKey ?? null,
      kind,
      safeContent,
      input.structured ? JSON.stringify(input.structured) : null,
      source,
      input.sourceRef ?? null,
      confidence,
      sensitivity,
      contentHash,
      searchText,
      expiresAt,
      input.actorId ?? userId,
    ],
  );

  if (inserted.rows.length > 0) {
    const record = toRecord(inserted.rows[0]);
    await auditMemory(input.tenantId, 'memory.created', input.actorId ?? null, {
      id: record.id,
      scope: record.scope,
      kind: record.kind,
      sensitivity: record.sensitivity,
      source: record.source,
      deduped: false,
    });
    return record;
  }

  // 唯一索引命中：刷新 updated_at 并返回既有行
  const existing = await queryDb<MemoryRow>(
    `SELECT * FROM kernel_memories
      WHERE tenant_id = $1 AND COALESCE(user_id, '') = COALESCE($2, '')
        AND content_hash = $3 AND deleted_at IS NULL
      LIMIT 1`,
    [input.tenantId, userId, contentHash],
  );
  const row = existing.rows[0];
  if (!row) {
    throw new KernelError('STATE_INVALID', '记忆写入冲突，请重试');
  }
  const refreshed = await queryDb<MemoryRow>(
    `UPDATE kernel_memories SET updated_at = NOW() WHERE id = $1 RETURNING *`,
    [row.id],
  );
  const record = toRecord(refreshed.rows[0] ?? row);
  await auditMemory(input.tenantId, 'memory.created', input.actorId ?? null, {
    id: record.id,
    scope: record.scope,
    kind: record.kind,
    sensitivity: record.sensitivity,
    source: record.source,
    deduped: true,
  });
  return record;
}

export interface RecallMemoriesInput {
  tenantId: string;
  userId?: string | null;
  orgId?: string | null;
  /** 调用方是否已确认可访问该组织；未确认时 org 作用域一律不召回 */
  orgAllowed?: boolean;
  sessionId?: string | null;
  scenarioKey?: string | null;
  query?: string | null;
  topK?: number;
  tokenBudget?: number;
  sensitivityMax?: Sensitivity | null;
}

export interface MemoryHit {
  memory: MemoryRecord;
  score: number;
  relevance: number;
}

/**
 * 记忆召回：先按作用域 + 敏感级别过滤，再按 keyword 相关度 + 时效 + 置信度排序。
 * query 为空时返回最近的记忆；有 query 但无词元命中时返回空（不做全量扫描）。
 */
export async function recallMemories(input: RecallMemoriesInput): Promise<MemoryHit[]> {
  const topK = Math.max(1, Math.min(50, Math.trunc(input.topK ?? 6)));
  const tokenBudget = Math.max(100, Math.trunc(input.tokenBudget ?? 1200));
  const queryText = buildSearchText(input.query ?? '');
  const clearance = input.sensitivityMax ?? 'internal';

  const { rows } = await queryDb<MemoryRow>(
    `SELECT m.*,
            CASE WHEN $7 <> ''
                 THEN COALESCE(ts_rank_cd(to_tsvector('simple', m.search_text), plainto_tsquery('simple', $7)), 0)
                 ELSE 0 END AS rank
       FROM kernel_memories m
      WHERE m.tenant_id = $1
        AND m.deleted_at IS NULL
        AND (m.expires_at IS NULL OR m.expires_at > NOW())
        AND (
          (m.scope = 'user' AND m.user_id = $2)
          OR (m.scope = 'session' AND $3::text IS NOT NULL AND m.scope_key = $3)
          OR (m.scope = 'org' AND $4::text IS NOT NULL AND m.org_id = $4 AND $5::boolean)
          OR (m.scope = 'scenario' AND $6::text IS NOT NULL AND m.scope_key = $6)
        )
        AND CASE m.sensitivity
              WHEN 'public' THEN 0 WHEN 'internal' THEN 1
              WHEN 'confidential' THEN 2 WHEN 'restricted' THEN 3 ELSE 1 END
            <= $8::int
        AND ($7 = '' OR to_tsvector('simple', m.search_text) @@ plainto_tsquery('simple', $7))
      ORDER BY rank DESC, m.updated_at DESC
      LIMIT $9`,
    [
      input.tenantId,
      input.userId ?? null,
      input.sessionId ?? null,
      input.orgId ?? null,
      Boolean(input.orgAllowed) && Boolean(input.orgId),
      input.scenarioKey ?? null,
      queryText,
      sensitivityRank(clearance),
      Math.max(topK * 4, 20),
    ],
  );

  const candidates = rows.map((row) => ({ row, record: toRecord(row) }));
  const maxRank = candidates.reduce(
    (acc, item) => Math.max(acc, Number(item.row.rank ?? 0)),
    0,
  );

  const scored = candidates.map((item) => {
    const relevance = maxRank > 0 ? Number(item.row.rank ?? 0) / maxRank : 0;
    const ageDays = Math.max(
      0,
      (Date.now() - new Date(item.record.updated_at).getTime()) / (24 * 60 * 60 * 1000),
    );
    const recency = Number.isFinite(ageDays) ? Math.pow(0.5, ageDays / 14) : 0;
    const score = queryText
      ? 0.6 * relevance + 0.25 * recency + 0.15 * item.record.confidence
      : 0.55 * recency + 0.45 * item.record.confidence;
    return { memory: item.record, relevance, score };
  });
  scored.sort((a, b) => b.score - a.score);

  const hits: MemoryHit[] = [];
  let used = 0;
  for (const item of scored) {
    if (hits.length >= topK) break;
    const cost = estimateTokens(item.memory.content);
    if (hits.length > 0 && used + cost > tokenBudget) continue;
    hits.push(item);
    used += cost;
  }

  if (hits.length > 0) {
    try {
      await createAuditApi({ scenarioKey: 'kernel.memory', tenantId: input.tenantId }).append({
        category: 'decision',
        action: 'memory.recall',
        payload: {
          ids: hits.map((hit) => hit.memory.id),
          scores: hits.map((hit) => Number(hit.score.toFixed(4))),
          hit_count: hits.length,
        },
      });
    } catch (err) {
      console.warn('[memory] recall audit failed:', err instanceof Error ? err.message : err);
    }
  }

  return hits;
}

export interface ListMemoriesInput {
  tenantId: string;
  userId?: string | null;
  orgId?: string | null;
  sessionId?: string | null;
  scenarioKey?: string | null;
  scope?: MemoryScope;
  kind?: MemoryKind;
  limit?: number;
  offset?: number;
}

/** 列出当前主体可见的记忆（不含内容以外的内部字段） */
export async function listMemories(input: ListMemoriesInput): Promise<MemoryRecord[]> {
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const { rows } = await queryDb<MemoryRow>(
    `SELECT m.* FROM kernel_memories m
      WHERE m.tenant_id = $1
        AND m.deleted_at IS NULL
        AND (
          (m.scope = 'user' AND m.user_id = $2)
          OR (m.scope = 'session' AND $3::text IS NOT NULL AND m.scope_key = $3)
          OR (m.scope = 'org' AND $4::text IS NOT NULL AND m.org_id = $4)
          OR (m.scope = 'scenario' AND $5::text IS NOT NULL AND m.scope_key = $5)
        )
        AND ($6::text IS NULL OR m.scope = $6)
        AND ($7::text IS NULL OR m.kind = $7)
      ORDER BY m.updated_at DESC
      LIMIT $8 OFFSET $9`,
    [
      input.tenantId,
      input.userId ?? null,
      input.sessionId ?? null,
      input.orgId ?? null,
      input.scenarioKey ?? null,
      input.scope ?? null,
      input.kind ?? null,
      limit,
      offset,
    ],
  );
  return rows.map(toRecord);
}

async function loadVisibleMemory(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
  actorRole?: string;
  isAdmin: boolean;
  denialAction: string;
}): Promise<MemoryRow> {
  const { rows } = await queryDb<MemoryRow>(
    `SELECT * FROM kernel_memories
      WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
        AND ($3::boolean OR user_id = $4 OR created_by = $4)
      LIMIT 1`,
    [input.id, input.tenantId, input.isAdmin, input.actorId],
  );
  const row = rows[0];
  if (!row) {
    await auditMemoryDenied(input.tenantId, input.denialAction, input.actorId, input.actorRole, {
      id: input.id,
      reason: 'not_found_or_forbidden',
    });
    throw new KernelError('RESOURCE_NOT_FOUND', '记忆不存在或无权访问');
  }
  return row;
}

/** 读取单条可见记忆（引用溯源用）；无权返回 null，不泄露存在性 */
export async function getVisibleMemory(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
  isAdmin?: boolean;
}): Promise<MemoryRecord | null> {
  const { rows } = await queryDb<MemoryRow>(
    `SELECT * FROM kernel_memories
      WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
        AND ($3::boolean OR user_id = $4 OR created_by = $4)
      LIMIT 1`,
    [input.id, input.tenantId, Boolean(input.isAdmin), input.actorId],
  );
  return rows[0] ? toRecord(rows[0]) : null;
}

export interface UpdateMemoryInput {
  tenantId: string;
  id: string;
  actorId: string | null;
  actorRole?: string;
  isAdmin?: boolean;
  content?: string;
  kind?: MemoryKind;
  sensitivity?: Sensitivity;
  confidence?: number;
  expiresAt?: string | null;
}

/** 修改记忆（所有者或管理员）；内容变更会重算 hash / search_text */
export async function updateMemory(input: UpdateMemoryInput): Promise<MemoryRecord> {
  const row = await loadVisibleMemory({
    tenantId: input.tenantId,
    id: input.id,
    actorId: input.actorId,
    actorRole: input.actorRole,
    isAdmin: Boolean(input.isAdmin),
    denialAction: 'memory.update_denied',
  });
  const kind = input.kind === undefined ? (row.kind as MemoryKind) : assertKind(input.kind);
  const sets: string[] = [];
  const params: unknown[] = [input.id, input.tenantId];
  const push = (sql: (index: number) => string, value: unknown) => {
    params.push(value);
    sets.push(sql(params.length));
  };

  if (input.content !== undefined) {
    const content = normalizeText(input.content);
    if (!content) throw new KernelError('TOOL_INPUT_INVALID', '记忆内容不能为空');
    const safe = guardContent(content, input.tenantId);
    push((i) => `content = $${i}`, safe);
    push((i) => `content_hash = $${i}`, hashText(safe));
    push((i) => `search_text = $${i}`, buildSearchText(safe));
  }
  if (input.kind !== undefined) push((i) => `kind = $${i}`, kind);
  if (input.sensitivity !== undefined) push((i) => `sensitivity = $${i}`, input.sensitivity);
  if (input.confidence !== undefined) {
    push((i) => `confidence = $${i}`, Math.min(1, Math.max(0, Number(input.confidence))));
  }
  if (input.expiresAt !== undefined) push((i) => `expires_at = $${i}`, input.expiresAt);

  if (sets.length === 0) return toRecord(row);

  try {
    const { rows } = await queryDb<MemoryRow>(
      `UPDATE kernel_memories SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      params,
    );
    const record = toRecord(rows[0]);
    await auditMemory(input.tenantId, 'memory.updated', input.actorId, {
      id: record.id,
      scope: record.scope,
      kind: record.kind,
      sensitivity: record.sensitivity,
    });
    return record;
  } catch (err) {
    if (err && typeof err === 'object' && (err as { code?: string }).code === '23505') {
      throw new KernelError('STATE_INVALID', '已存在相同内容的记忆');
    }
    throw err;
  }
}

/** 软删除（用户/管理员）；法律保留命中时拒绝 */
export async function deleteMemory(input: {
  tenantId: string;
  id: string;
  actorId: string | null;
  actorRole?: string;
  isAdmin?: boolean;
}): Promise<{ id: string; deleted: true }> {
  await loadVisibleMemory({
    tenantId: input.tenantId,
    id: input.id,
    actorId: input.actorId,
    actorRole: input.actorRole,
    isAdmin: Boolean(input.isAdmin),
    denialAction: 'memory.delete_denied',
  });
  if (await isResourceHeld(input.tenantId, 'memories', input.id)) {
    throw new KernelError('LEGAL_HOLD_CONFLICT', '该记忆处于法律保留中，无法删除');
  }
  await queryDb(
    `UPDATE kernel_memories SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND tenant_id = $2`,
    [input.id, input.tenantId],
  );
  await auditMemory(input.tenantId, 'memory.deleted', input.actorId, {
    id: input.id,
    reason: 'user',
  });
  return { id: input.id, deleted: true };
}

/** 清理到期记忆（软删）；返回本次处理数量 */
export async function purgeExpiredMemories(
  tenantId: string,
  limit = 200,
): Promise<number> {
  const { rows } = await queryDb<{ id: string }>(
    `UPDATE kernel_memories SET deleted_at = NOW(), updated_at = NOW()
      WHERE id IN (
        SELECT id FROM kernel_memories
         WHERE tenant_id = $1 AND deleted_at IS NULL
           AND expires_at IS NOT NULL AND expires_at < NOW()
         ORDER BY expires_at ASC
         LIMIT $2
      )
      RETURNING id`,
    [tenantId, Math.max(1, Math.min(2000, Math.trunc(limit)))],
  );
  if (rows.length > 0) {
    await auditMemory(tenantId, 'memory.deleted', null, {
      count: rows.length,
      reason: 'expired',
    });
  }
  return rows.length;
}

/** 用新事实替代旧事实：旧行标记 superseded_by，不物理删除 */
export async function supersedeMemory(input: {
  tenantId: string;
  oldId: string;
  newId: string;
  actorId?: string | null;
}): Promise<void> {
  const { rowCount } = await queryDb(
    `UPDATE kernel_memories SET superseded_by = $3, updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
    [input.oldId, input.tenantId, input.newId],
  );
  if (rowCount > 0) {
    await auditMemory(input.tenantId, 'memory.superseded', input.actorId ?? null, {
      id: input.oldId,
      superseded_by: input.newId,
    });
  }
}
