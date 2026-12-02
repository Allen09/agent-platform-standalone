/**
 * P2.1 知识库：入库、切分、索引与关键词检索。
 *
 * 设计要点：
 *   - 入库复用 lib/file-parse 的 parseFileText（pdf/docx/xlsx/text）；
 *   - (kb_id, checksum) 唯一，重复上传直接返回既有文档，不重复建 chunk；
 *   - 切分为标题感知 + token 预算（默认 700 / overlap 80）；
 *   - search_text 存分词结果，查询与索引共用同一分词；
 *   - 检索 SQL 先做 ACL 过滤（fail-closed），再排序；
 *   - 嵌入可选：网关不可用时只写内容与关键词索引。
 */
import { queryDb } from '@/lib/db';
import { getFileRow, parseMaxChars } from '@/lib/file-refs';
import { parseFileText } from '@/lib/file-parse';
import { embedTexts } from '@/lib/embeddings';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';
import { newId } from '../util';
import { filterOutput } from '../security';
import type { RetrievalAccessContext, Sensitivity } from '../retrieval/access';
import { buildSearchText, hashText, normalizeText } from '../retrieval/text';
import { chunkText } from './chunk';

export { chunkText, type ChunkOptions, type TextChunk } from './chunk';

export const KNOWLEDGE_VISIBILITIES = ['private', 'org', 'tenant'] as const;
export type KnowledgeVisibility = (typeof KNOWLEDGE_VISIBILITIES)[number];

export const ACL_SUBJECT_TYPES = ['user', 'role', 'org'] as const;
export type AclSubjectType = (typeof ACL_SUBJECT_TYPES)[number];

export const ACL_PERMISSIONS = ['read', 'write', 'admin'] as const;
export type AclPermission = (typeof ACL_PERMISSIONS)[number];

const MAX_TITLE_CHARS = 200;
const MAX_CHUNKS_PER_DOC = 2000;
const EMBED_BATCH = 64;

export interface KnowledgeBaseRecord {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  visibility: KnowledgeVisibility;
  status: string;
  embedding_model: string | null;
  embedding_dim: number | null;
  chunk_size: number;
  chunk_overlap: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

interface KnowledgeBaseRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  visibility: string;
  status: string;
  embedding_model: string | null;
  embedding_dim: number | null;
  chunk_size: number;
  chunk_overlap: number;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function toBase(row: KnowledgeBaseRow): KnowledgeBaseRecord {
  return {
    id: row.id,
    tenant_id: row.tenant_id,
    name: row.name,
    description: row.description,
    visibility: row.visibility as KnowledgeVisibility,
    status: row.status,
    embedding_model: row.embedding_model,
    embedding_dim: row.embedding_dim === null ? null : Number(row.embedding_dim),
    chunk_size: Number(row.chunk_size),
    chunk_overlap: Number(row.chunk_overlap),
    created_by: row.created_by,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
  };
}

// ---------------------------------------------------------------------------
// 知识库 / ACL
// ---------------------------------------------------------------------------

async function auditKnowledge(
  tenantId: string,
  action: string,
  actorId: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  try {
    await createAuditApi({ scenarioKey: 'kernel.knowledge', tenantId }).append({
      category: 'state_changed',
      action,
      resourceType: 'kernel_knowledge',
      resourceId: String(payload.id ?? payload.kb_id ?? ''),
      payload: { ...payload, actor_id: actorId },
    });
  } catch (err) {
    console.warn('[knowledge] audit failed:', action, err instanceof Error ? err.message : err);
  }
}

export interface CreateKnowledgeBaseInput {
  tenantId: string;
  name: string;
  description?: string | null;
  visibility?: KnowledgeVisibility;
  chunkSize?: number;
  chunkOverlap?: number;
  createdBy?: string | null;
}

export async function createKnowledgeBase(
  input: CreateKnowledgeBaseInput,
): Promise<KnowledgeBaseRecord> {
  const name = normalizeText(input.name).slice(0, MAX_TITLE_CHARS);
  if (!name) throw new KernelError('TOOL_INPUT_INVALID', '知识库名称不能为空');
  const visibility = (input.visibility ?? 'private') as KnowledgeVisibility;
  if (!(KNOWLEDGE_VISIBILITIES as readonly string[]).includes(visibility)) {
    throw new KernelError('TOOL_INPUT_INVALID', `不支持的可见性：${String(visibility)}`);
  }
  const chunkSize = clamp(input.chunkSize ?? 700, 120, 4000);
  const chunkOverlap = clamp(input.chunkOverlap ?? 80, 0, Math.floor(chunkSize / 2));

  const { rows } = await queryDb<KnowledgeBaseRow>(
    `INSERT INTO kernel_knowledge_bases
       (id, tenant_id, name, description, visibility, chunk_size, chunk_overlap, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING *`,
    [
      newId('kb'),
      input.tenantId,
      name,
      input.description ? normalizeText(input.description) : null,
      visibility,
      chunkSize,
      chunkOverlap,
      input.createdBy ?? null,
    ],
  );
  const record = toBase(rows[0]);
  await auditKnowledge(input.tenantId, 'kb.created', input.createdBy ?? null, {
    id: record.id,
    visibility: record.visibility,
  });
  return record;
}

export async function listKnowledgeBases(
  tenantId: string,
  actorId: string | null = null,
): Promise<KnowledgeBaseRecord[]> {
  const { rows } = await queryDb<KnowledgeBaseRow>(
    `SELECT * FROM kernel_knowledge_bases
      WHERE tenant_id = $1 AND status <> 'deleted'
        AND (visibility <> 'private' OR created_by = $2)
      ORDER BY updated_at DESC`,
    [tenantId, actorId],
  );
  return rows.map(toBase);
}

export async function getKnowledgeBase(
  tenantId: string,
  id: string,
): Promise<KnowledgeBaseRecord | null> {
  const { rows } = await queryDb<KnowledgeBaseRow>(
    `SELECT * FROM kernel_knowledge_bases WHERE id = $1 AND tenant_id = $2 AND status <> 'deleted'`,
    [id, tenantId],
  );
  return rows[0] ? toBase(rows[0]) : null;
}

export interface KnowledgeAclEntry {
  subject_type: AclSubjectType;
  subject_id: string;
  permission: AclPermission;
}

/** 覆盖式写 ACL（先校验知识库归属） */
export async function setKnowledgeAcl(input: {
  tenantId: string;
  kbId: string;
  entries: KnowledgeAclEntry[];
  actorId?: string | null;
}): Promise<KnowledgeAclEntry[]> {
  const kb = await getKnowledgeBase(input.tenantId, input.kbId);
  if (!kb) throw new KernelError('RESOURCE_NOT_FOUND', '知识库不存在');

  const entries: KnowledgeAclEntry[] = [];
  for (const entry of input.entries) {
    const subjectType = entry.subject_type;
    const permission = entry.permission ?? 'read';
    if (!(ACL_SUBJECT_TYPES as readonly string[]).includes(subjectType)) {
      throw new KernelError('TOOL_INPUT_INVALID', `不支持的 ACL 主体：${String(subjectType)}`);
    }
    if (!(ACL_PERMISSIONS as readonly string[]).includes(permission)) {
      throw new KernelError('TOOL_INPUT_INVALID', `不支持的 ACL 权限：${String(permission)}`);
    }
    const subjectId = normalizeText(entry.subject_id);
    if (!subjectId) throw new KernelError('TOOL_INPUT_INVALID', 'ACL 主体 ID 不能为空');
    entries.push({ subject_type: subjectType, subject_id: subjectId, permission });
  }

  await queryDb(`DELETE FROM kernel_knowledge_acl WHERE kb_id = $1`, [input.kbId]);
  for (const entry of entries) {
    await queryDb(
      `INSERT INTO kernel_knowledge_acl (kb_id, subject_type, subject_id, permission)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (kb_id, subject_type, subject_id) DO UPDATE SET permission = EXCLUDED.permission`,
      [input.kbId, entry.subject_type, entry.subject_id, entry.permission],
    );
  }
  await auditKnowledge(input.tenantId, 'kb.acl_updated', input.actorId ?? null, {
    kb_id: input.kbId,
    entries: entries.length,
  });
  return entries;
}

export async function listKnowledgeAcl(input: {
  tenantId: string;
  kbId: string;
}): Promise<KnowledgeAclEntry[]> {
  const kb = await getKnowledgeBase(input.tenantId, input.kbId);
  if (!kb) throw new KernelError('RESOURCE_NOT_FOUND', '知识库不存在');
  const { rows } = await queryDb<KnowledgeAclEntry & { permission: string }>(
    `SELECT subject_type, subject_id, permission FROM kernel_knowledge_acl WHERE kb_id = $1`,
    [input.kbId],
  );
  return rows.map((row) => ({
    subject_type: row.subject_type,
    subject_id: row.subject_id,
    permission: row.permission as AclPermission,
  }));
}

// ---------------------------------------------------------------------------
// 入库
// ---------------------------------------------------------------------------

export interface KnowledgeDocumentRecord {
  id: string;
  kb_id: string;
  tenant_id: string;
  title: string;
  source_type: string;
  file_id: string | null;
  checksum: string;
  version: number;
  parse_kind: string | null;
  status: string;
  chunk_count: number;
  error: string | null;
  acl: Record<string, unknown> | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

interface KnowledgeDocumentRow {
  id: string;
  kb_id: string;
  tenant_id: string;
  title: string;
  source_type: string;
  file_id: string | null;
  uri: string | null;
  checksum: string;
  version: number | string;
  parse_kind: string | null;
  status: string;
  chunk_count: number | string;
  error: string | null;
  acl: Record<string, unknown> | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}

function toDocument(row: KnowledgeDocumentRow): KnowledgeDocumentRecord {
  return {
    id: row.id,
    kb_id: row.kb_id,
    tenant_id: row.tenant_id,
    title: row.title,
    source_type: row.source_type,
    file_id: row.file_id,
    checksum: row.checksum,
    version: Number(row.version ?? 1),
    parse_kind: row.parse_kind,
    status: row.status,
    chunk_count: Number(row.chunk_count ?? 0),
    error: row.error,
    acl: row.acl ?? null,
    created_by: row.created_by,
    created_at: iso(row.created_at) ?? '',
    updated_at: iso(row.updated_at) ?? '',
    deleted_at: iso(row.deleted_at),
  };
}

export interface IngestDocumentInput {
  tenantId: string;
  kbId: string;
  title?: string;
  text?: string;
  fileId?: string;
  uri?: string;
  sourceType?: 'file' | 'url' | 'text' | 'api';
  createdBy?: string | null;
  acl?: Record<string, unknown> | null;
}

export interface IngestDocumentResult {
  document: KnowledgeDocumentRecord;
  duplicate: boolean;
}

async function loadTextForIngest(input: IngestDocumentInput): Promise<{
  text: string;
  title: string;
  parseKind: string | null;
  sourceType: string;
}> {
  if (input.fileId) {
    const row = await getFileRow(input.fileId);
    if (!row) throw new KernelError('RESOURCE_NOT_FOUND', '文件不存在');
    const parsed = await parseFileText(row, { maxChars: parseMaxChars() });
    return {
      text: parsed.text,
      title: input.title ? normalizeText(input.title) : row.filename,
      parseKind: parsed.kind,
      sourceType: 'file',
    };
  }
  if (typeof input.text === 'string' && input.text.trim()) {
    return {
      text: normalizeText(input.text),
      title: input.title ? normalizeText(input.title) : '未命名文档',
      parseKind: 'text',
      sourceType: input.sourceType ?? 'text',
    };
  }
  throw new KernelError('TOOL_INPUT_INVALID', '必须提供 file_id 或 text 之一');
}

/** 入库（幂等）：解析 → 切分 → 索引（嵌入可选）→ ready */
export async function ingestDocument(
  input: IngestDocumentInput,
): Promise<IngestDocumentResult> {
  const kb = await getKnowledgeBase(input.tenantId, input.kbId);
  if (!kb) throw new KernelError('RESOURCE_NOT_FOUND', '知识库不存在');

  const loaded = await loadTextForIngest(input);
  const guarded = filterOutput(loaded.text, {
    tenantId: input.tenantId,
    maxChars: parseMaxChars(),
    blockOnHigh: true,
  });
  if (guarded.blocked) {
    throw new KernelError('OUTPUT_BLOCKED', '文档内容疑似包含敏感凭据，已拒绝入库');
  }
  const text = guarded.text;
  if (!text.trim()) throw new KernelError('TOOL_INPUT_INVALID', '文档解析后没有可用文本');

  const title = (input.title ? normalizeText(input.title) : loaded.title).slice(0, MAX_TITLE_CHARS);
  const checksum = hashText(text);

  const duplicated = await queryDb<KnowledgeDocumentRow>(
    `SELECT * FROM kernel_knowledge_documents
      WHERE kb_id = $1 AND checksum = $2 AND deleted_at IS NULL LIMIT 1`,
    [input.kbId, checksum],
  );
  if (duplicated.rows[0]) {
    return { document: toDocument(duplicated.rows[0]), duplicate: true };
  }

  const documentId = newId('doc');
  const inserted = await queryDb<KnowledgeDocumentRow>(
    `INSERT INTO kernel_knowledge_documents
       (id, kb_id, tenant_id, title, source_type, file_id, uri, checksum, version,
        parse_kind, status, acl, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,'parsing',$10::jsonb,$11)
     RETURNING *`,
    [
      documentId,
      input.kbId,
      input.tenantId,
      title,
      input.fileId ? 'file' : loaded.sourceType,
      input.fileId ?? null,
      input.uri ?? null,
      checksum,
      loaded.parseKind,
      input.acl ? JSON.stringify(input.acl) : null,
      input.createdBy ?? null,
    ],
  );
  const document = toDocument(inserted.rows[0]);

  try {
    const chunks = chunkText(text, {
      chunkSize: kb.chunk_size,
      chunkOverlap: kb.chunk_overlap,
    }).slice(0, MAX_CHUNKS_PER_DOC);
    if (chunks.length === 0) {
      throw new Error('切分后没有产生任何片段');
    }

    // 嵌入是可选的：网关不可用时返回 null，仅保留关键词索引
    const embeddingResult = await embedTexts(
      chunks.slice(0, EMBED_BATCH).map((chunk) => chunk.content),
    );

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      const vector = embeddingResult?.vectors[index] ?? null;
      await queryDb(
        `INSERT INTO kernel_knowledge_chunks
           (id, kb_id, document_id, tenant_id, seq, content, search_text, token_count,
            metadata, content_hash, embedding, embedding_model, embedding_dim)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13)
         ON CONFLICT (document_id, seq) DO NOTHING`,
        [
          newId('chk'),
          input.kbId,
          documentId,
          input.tenantId,
          chunk.metadata.seq,
          chunk.content,
          buildSearchText(chunk.content),
          chunk.token_count,
          JSON.stringify({ ...chunk.metadata, source_version: 1 }),
          hashText(chunk.content),
          vector,
          vector ? embeddingResult?.model ?? null : null,
          vector ? vector.length : null,
        ],
      );
    }

    const updated = await queryDb<KnowledgeDocumentRow>(
      `UPDATE kernel_knowledge_documents
          SET status = 'ready', chunk_count = $2, updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [documentId, chunks.length],
    );
    await auditKnowledge(input.tenantId, 'doc.ingested', input.createdBy ?? null, {
      id: documentId,
      kb_id: input.kbId,
      chunks: chunks.length,
      embedded: Boolean(embeddingResult),
    });
    return { document: toDocument(updated.rows[0]), duplicate: false };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await queryDb(
      `UPDATE kernel_knowledge_documents
          SET status = 'failed', error = $2, updated_at = NOW() WHERE id = $1`,
      [documentId, message.slice(0, 500)],
    ).catch(() => undefined);
    await queryDb(`DELETE FROM kernel_knowledge_chunks WHERE document_id = $1`, [documentId]).catch(
      () => undefined,
    );
    throw new KernelError('STATE_INVALID', `文档入库失败：${message}`);
  }
}

export async function listDocuments(input: {
  tenantId: string;
  kbId: string;
  limit?: number;
  offset?: number;
}): Promise<KnowledgeDocumentRecord[]> {
  const kb = await getKnowledgeBase(input.tenantId, input.kbId);
  if (!kb) throw new KernelError('RESOURCE_NOT_FOUND', '知识库不存在');
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const { rows } = await queryDb<KnowledgeDocumentRow>(
    `SELECT * FROM kernel_knowledge_documents
      WHERE kb_id = $1 AND tenant_id = $2 AND deleted_at IS NULL
      ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
    [input.kbId, input.tenantId, limit, offset],
  );
  return rows.map(toDocument);
}

/** 软删除文档并同步软删 chunk */
export async function deleteDocument(input: {
  tenantId: string;
  documentId: string;
  actorId?: string | null;
}): Promise<void> {
  const { rows } = await queryDb<{ id: string; kb_id: string }>(
    `UPDATE kernel_knowledge_documents
        SET deleted_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL
      RETURNING id, kb_id`,
    [input.documentId, input.tenantId],
  );
  if (!rows[0]) throw new KernelError('RESOURCE_NOT_FOUND', '文档不存在');
  await queryDb(
    `UPDATE kernel_knowledge_chunks SET deleted_at = NOW() WHERE document_id = $1 AND deleted_at IS NULL`,
    [input.documentId],
  );
  await auditKnowledge(input.tenantId, 'doc.deleted', input.actorId ?? null, {
    id: input.documentId,
    kb_id: rows[0].kb_id,
  });
}

/** 删除知识库（级联文档/chunk/ACL） */
export async function deleteKnowledgeBase(input: {
  tenantId: string;
  kbId: string;
  actorId?: string | null;
}): Promise<void> {
  const kb = await getKnowledgeBase(input.tenantId, input.kbId);
  if (!kb) throw new KernelError('RESOURCE_NOT_FOUND', '知识库不存在');
  await queryDb(`DELETE FROM kernel_knowledge_acl WHERE kb_id = $1`, [input.kbId]);
  await queryDb(
    `DELETE FROM kernel_knowledge_bases WHERE id = $1 AND tenant_id = $2`,
    [input.kbId, input.tenantId],
  );
  await auditKnowledge(input.tenantId, 'kb.deleted', input.actorId ?? null, { id: input.kbId });
}

// ---------------------------------------------------------------------------
// 检索（关键词）
// ---------------------------------------------------------------------------

/** 访问条件：租户内的知识库可见性 + ACL + 文档级 ACL（更严） */
const KNOWLEDGE_FROM = `
  FROM kernel_knowledge_chunks c
  JOIN kernel_knowledge_bases kb
    ON kb.id = c.kb_id AND kb.status = 'active' AND kb.tenant_id = $1
  JOIN kernel_knowledge_documents d
    ON d.id = c.document_id AND d.deleted_at IS NULL
`;

const KNOWLEDGE_ACCESS = `
  (
    kb.visibility = 'tenant'
    OR (kb.visibility = 'private' AND kb.created_by = $3)
    OR (kb.visibility = 'org' AND cardinality($5::text[]) > 0)
    OR EXISTS (
      SELECT 1 FROM kernel_knowledge_acl a
       WHERE a.kb_id = kb.id
         AND a.permission IN ('read','write','admin')
         AND (
           (a.subject_type = 'user' AND a.subject_id = $3)
           OR (a.subject_type = 'role' AND a.subject_id = ANY($4::text[]))
           OR (a.subject_type = 'org'  AND a.subject_id = ANY($5::text[]))
         )
    )
  )
  AND (
    d.acl IS NULL
    OR (
      NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(COALESCE(d.acl->'deny_users','[]'::jsonb)) x
         WHERE x = $3
      )
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(COALESCE(d.acl->'deny_roles','[]'::jsonb)) x
         WHERE x = ANY($4::text[])
      )
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(COALESCE(d.acl->'deny_orgs','[]'::jsonb)) x
         WHERE x = ANY($5::text[])
      )
      AND (
        COALESCE(jsonb_array_length(d.acl->'allow_users'), 0)
        + COALESCE(jsonb_array_length(d.acl->'allow_roles'), 0)
        + COALESCE(jsonb_array_length(d.acl->'allow_orgs'), 0) = 0
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(COALESCE(d.acl->'allow_users','[]'::jsonb)) x
           WHERE x = $3
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(COALESCE(d.acl->'allow_roles','[]'::jsonb)) x
           WHERE x = ANY($4::text[])
        )
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(COALESCE(d.acl->'allow_orgs','[]'::jsonb)) x
           WHERE x = ANY($5::text[])
        )
      )
    )
  )
`;

function sensitivityClause(index: number): string {
  return `(
    $${index}::text IS NULL
    OR CASE COALESCE(c.metadata->>'sensitivity','internal')
         WHEN 'public' THEN 0 WHEN 'internal' THEN 1
         WHEN 'confidential' THEN 2 WHEN 'restricted' THEN 3 ELSE 1 END
       <= CASE $${index}
            WHEN 'public' THEN 0 WHEN 'internal' THEN 1
            WHEN 'confidential' THEN 2 WHEN 'restricted' THEN 3 ELSE 1 END
  )`;
}

export interface KnowledgeHit {
  chunk_id: string;
  kb_id: string;
  document_id: string;
  kb_name: string;
  title: string;
  version: number;
  content: string;
  content_hash: string;
  metadata: Record<string, unknown> | null;
  embedding: number[] | null;
  rank: number;
}

interface KnowledgeHitRow {
  chunk_id: string;
  kb_id: string;
  document_id: string;
  kb_name: string;
  title: string;
  version: number | string;
  content: string;
  content_hash: string;
  metadata: Record<string, unknown> | null;
  embedding: number[] | null;
  rank: number | string;
}

function toHit(row: KnowledgeHitRow): KnowledgeHit {
  return {
    chunk_id: row.chunk_id,
    kb_id: row.kb_id,
    document_id: row.document_id,
    kb_name: row.kb_name,
    title: row.title,
    version: Number(row.version ?? 1),
    content: row.content,
    content_hash: row.content_hash,
    metadata: row.metadata ?? null,
    embedding: row.embedding ?? null,
    rank: Number(row.rank ?? 0),
  };
}

export interface KeywordSearchInput {
  access: RetrievalAccessContext;
  kbIds?: string[];
  query: string;
  limit?: number;
  sensitivityMax?: Sensitivity | null;
}

/** 关键词检索：ACL 前置过滤 + ts_rank_cd 排序 */
export async function keywordSearchKnowledge(
  input: KeywordSearchInput,
): Promise<KnowledgeHit[]> {
  const queryText = buildSearchText(input.query);
  if (!queryText) return [];
  const limit = Math.max(1, Math.min(200, Math.trunc(input.limit ?? 20)));
  const { rows } = await queryDb<KnowledgeHitRow>(
    `SELECT c.id AS chunk_id, c.kb_id, c.document_id, c.content, c.content_hash,
            c.metadata, c.embedding, kb.name AS kb_name, d.title, d.version,
            ts_rank_cd(to_tsvector('simple', c.search_text), plainto_tsquery('simple', $6)) AS rank
       ${KNOWLEDGE_FROM}
      WHERE c.tenant_id = $1
        AND c.deleted_at IS NULL
        AND ($2::text[] IS NULL OR c.kb_id = ANY($2::text[]))
        AND ${KNOWLEDGE_ACCESS}
        AND ${sensitivityClause(8)}
        AND to_tsvector('simple', c.search_text) @@ plainto_tsquery('simple', $6)
      ORDER BY rank DESC, c.created_at DESC
      LIMIT $7`,
    [
      input.access.tenantId,
      Array.isArray(input.kbIds) ? input.kbIds : null,
      input.access.userId,
      input.access.roles,
      input.access.orgIds,
      queryText,
      limit,
      input.sensitivityMax ?? null,
    ],
  );
  return rows.map(toHit);
}

/** 向量候选集：同样先做 ACL 过滤，再取有 embedding 的 chunk */
export async function listVectorCandidates(input: {
  access: RetrievalAccessContext;
  kbIds?: string[];
  limit?: number;
  sensitivityMax?: Sensitivity | null;
}): Promise<KnowledgeHit[]> {
  const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 500)));
  const { rows } = await queryDb<KnowledgeHitRow>(
    `SELECT c.id AS chunk_id, c.kb_id, c.document_id, c.content, c.content_hash,
            c.metadata, c.embedding, kb.name AS kb_name, d.title, d.version, 0 AS rank
       ${KNOWLEDGE_FROM}
      WHERE c.tenant_id = $1
        AND c.deleted_at IS NULL
        AND c.embedding IS NOT NULL
        AND ($2::text[] IS NULL OR c.kb_id = ANY($2::text[]))
        AND ${KNOWLEDGE_ACCESS}
        AND ${sensitivityClause(6)}
      ORDER BY c.created_at DESC
      LIMIT $7`,
    [
      input.access.tenantId,
      Array.isArray(input.kbIds) ? input.kbIds : null,
      input.access.userId,
      input.access.roles,
      input.access.orgIds,
      input.sensitivityMax ?? null,
      limit,
    ],
  );
  return rows.map(toHit);
}

/** 引用溯源：按 chunk 取回并重新做一次 ACL 校验（fail-closed） */
export async function getAccessibleChunk(input: {
  access: RetrievalAccessContext;
  kbId: string;
  documentId: string;
  chunkId: string;
}): Promise<KnowledgeHit | null> {
  const { rows } = await queryDb<KnowledgeHitRow>(
    `SELECT c.id AS chunk_id, c.kb_id, c.document_id, c.content, c.content_hash,
            c.metadata, c.embedding, kb.name AS kb_name, d.title, d.version, 0 AS rank
       ${KNOWLEDGE_FROM}
      WHERE c.tenant_id = $1
        AND c.deleted_at IS NULL
        AND c.id = $6 AND c.document_id = $7 AND c.kb_id = $8
        AND ($2::text[] IS NULL OR c.kb_id = ANY($2::text[]))
        AND ${KNOWLEDGE_ACCESS}
        AND ${sensitivityClause(9)}
      LIMIT 1`,
    [
      input.access.tenantId,
      null,
      input.access.userId,
      input.access.roles,
      input.access.orgIds,
      input.chunkId,
      input.documentId,
      input.kbId,
      null,
    ],
  );
  return rows[0] ? toHit(rows[0]) : null;
}
