/**
 * P2.1 混合检索（keyword / vector / hybrid）。
 *
 * 约定：
 *   - 关键词走 PostgreSQL ts_rank_cd；向量走应用侧余弦（候选集先过 ACL）；
 *   - hybrid 用 RRF(k=60) 融合两路，嵌入不可用时自动降级 keyword 并标记 degraded；
 *   - 命中内容一律按不可信数据块处理（调用方用 wrapUntrusted 包裹）；
 *   - 检索审计只记 query_hash 与统计，不记 query 原文。
 */
import { queryDb } from '@/lib/db';
import { embedTexts } from '@/lib/embeddings';
import { createAuditApi } from '../audit';
import { newId } from '../util';
import { filterOutput, type CitationSource } from '../security';
import { recallMemories, getVisibleMemory, type MemoryKind } from '../memory';
import {
  getAccessibleChunk,
  keywordSearchKnowledge,
  listVectorCandidates,
  type KnowledgeHit,
} from '../knowledge';
import { sensitivityRank, type RetrievalAccessContext, type Sensitivity } from './access';
import { cosineSimilarity, normalizeScores, rrfFuse } from './scoring';
import { estimateTokens, hashText, truncateByTokens } from './text';

export type RetrievalMode = 'keyword' | 'vector' | 'hybrid';

export interface RetrievalSearchInput {
  access: RetrievalAccessContext;
  mode?: RetrievalMode;
  query: string;
  kbIds?: string[];
  includeMemory?: boolean;
  memoryKinds?: MemoryKind[];
  topK?: number;
  sensitivityMax?: Sensitivity | null;
  includeContent?: boolean;
  sessionId?: string | null;
  scenarioKey?: string | null;
}

export interface RetrievalHit {
  ref: string;
  kind: 'knowledge' | 'memory';
  title: string;
  locator?: string;
  score: number;
  snippet: string;
  content?: string;
  content_hash: string;
  kb_id?: string;
  document_id?: string;
  chunk_id?: string;
  memory_id?: string;
  metadata?: Record<string, unknown> | null;
}

export interface RetrievalSearchResult {
  mode: RetrievalMode;
  degraded: boolean;
  partial: boolean;
  hits: RetrievalHit[];
  latency_ms: number;
}

const SNIPPET_TOKENS = 160;
const CANDIDATE_FACTOR = 6;

/** 环境默认模式：RETRIEVAL_MODE=keyword|vector|hybrid */
export function defaultRetrievalMode(): RetrievalMode {
  const raw = (process.env.RETRIEVAL_MODE ?? 'hybrid').trim().toLowerCase();
  if (raw === 'keyword' || raw === 'vector' || raw === 'hybrid') return raw;
  return 'hybrid';
}

function locatorOf(metadata: Record<string, unknown> | null | undefined): string | undefined {
  if (!metadata) return undefined;
  const parts: string[] = [];
  const heading = metadata.heading_path;
  if (Array.isArray(heading) && heading.length > 0) parts.push(heading.join(' / '));
  if (metadata.page !== undefined && metadata.page !== null) parts.push(`p.${String(metadata.page)}`);
  if (metadata.sheet !== undefined && metadata.sheet !== null) {
    parts.push(`Sheet ${String(metadata.sheet)}`);
  }
  if (metadata.row_range !== undefined && metadata.row_range !== null) {
    parts.push(`行 ${String(metadata.row_range)}`);
  }
  return parts.length > 0 ? parts.join(' | ') : undefined;
}

function safeSnippet(content: string, tenantId: string): string {
  const truncated = truncateByTokens(content, SNIPPET_TOKENS);
  const filtered = filterOutput(truncated, { tenantId, maxChars: 1200 });
  return filtered.text;
}

function knowledgeToHit(
  hit: KnowledgeHit,
  score: number,
  tenantId: string,
  includeContent: boolean,
): RetrievalHit {
  const ref = `kb:${hit.kb_id}:${hit.document_id}:${hit.chunk_id}`;
  const locator = locatorOf(hit.metadata);
  return {
    ref,
    kind: 'knowledge',
    title: hit.title || hit.kb_name,
    locator,
    score,
    snippet: safeSnippet(hit.content, tenantId),
    ...(includeContent ? { content: hit.content } : {}),
    content_hash: hit.content_hash,
    kb_id: hit.kb_id,
    document_id: hit.document_id,
    chunk_id: hit.chunk_id,
    metadata: hit.metadata,
  };
}

async function auditRetrieval(input: {
  tenantId: string;
  userId: string | null;
  mode: RetrievalMode;
  query: string;
  kbIds: string[] | null;
  hits: number;
  degraded: boolean;
  latencyMs: number;
  sensitivityMax: Sensitivity | null;
}): Promise<void> {
  try {
    await queryDb(
      `INSERT INTO kernel_retrieval_queries
         (id, tenant_id, user_id, mode, query_hash, filters, kb_ids, hits, degraded, latency_ms)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10)`,
      [
        newId('rq'),
        input.tenantId,
        input.userId,
        input.mode,
        hashText(input.query),
        JSON.stringify({
          sensitivity_max: input.sensitivityMax,
          kb_ids: input.kbIds,
        }),
        input.kbIds,
        input.hits,
        input.degraded,
        input.latencyMs,
      ],
    );
    // 与检索审计并行记录，便于检索链路单独观测
    await createAuditApi({ scenarioKey: 'kernel.retrieval', tenantId: input.tenantId }).append({
      category: 'decision',
      action: 'retrieval.query',
      payload: {
        mode: input.mode,
        query_hash: hashText(input.query),
        hits: input.hits,
        degraded: input.degraded,
        latency_ms: input.latencyMs,
      },
    });
  } catch (err) {
    console.warn('[retrieval] audit failed:', err instanceof Error ? err.message : err);
  }
}

/** 混合检索入口 */
export async function search(input: RetrievalSearchInput): Promise<RetrievalSearchResult> {
  const started = Date.now();
  const query = String(input.query ?? '').trim();
  const topK = Math.max(1, Math.min(50, Math.trunc(input.topK ?? 8)));
  const sensitivityMax = input.sensitivityMax ?? input.access.clearance;
  const kbIds = Array.isArray(input.kbIds) ? input.kbIds : undefined;
  const candidateLimit = Math.max(topK * CANDIDATE_FACTOR, 20);

  if (!query) {
    return { mode: input.mode ?? defaultRetrievalMode(), degraded: false, partial: false, hits: [], latency_ms: 0 };
  }

  const requested = input.mode ?? defaultRetrievalMode();
  let degraded = false;
  let effective: RetrievalMode = requested;
  let keywordHits: KnowledgeHit[] = [];
  let vectorHits: Array<{ hit: KnowledgeHit; cosine: number }> = [];

  if (requested === 'keyword' || requested === 'hybrid') {
    keywordHits = await keywordSearchKnowledge({
      access: input.access,
      kbIds,
      query,
      limit: candidateLimit,
      sensitivityMax,
    });
  }

  if (requested !== 'keyword') {
    const embedded = await embedTexts([query]);
    if (!embedded) {
      degraded = true;
      effective = 'keyword';
      if (keywordHits.length === 0) {
        keywordHits = await keywordSearchKnowledge({
          access: input.access,
          kbIds,
          query,
          limit: candidateLimit,
          sensitivityMax,
        });
      }
    } else {
      const candidates = await listVectorCandidates({
        access: input.access,
        kbIds,
        limit: 500,
        sensitivityMax,
      });
      const queryVector = embedded.vectors[0];
      vectorHits = candidates
        .map((hit) => ({ hit, cosine: cosineSimilarity(queryVector, hit.embedding ?? []) }))
        .filter((item) => item.cosine > 0)
        .sort((a, b) => b.cosine - a.cosine)
        .slice(0, candidateLimit);
    }
  }

  let knowledgeHits: RetrievalHit[] = [];
  if (effective === 'keyword') {
    const scores = normalizeScores(keywordHits.map((hit) => hit.rank));
    knowledgeHits = keywordHits.map((hit, index) =>
      knowledgeToHit(hit, scores[index], input.access.tenantId, Boolean(input.includeContent)),
    );
  } else if (effective === 'vector') {
    knowledgeHits = vectorHits.map((item) =>
      knowledgeToHit(
        item.hit,
        Math.max(0, Math.min(1, item.cosine)),
        input.access.tenantId,
        Boolean(input.includeContent),
      ),
    );
  } else {
    const fused = rrfFuse(
      [keywordHits, vectorHits.map((item) => item.hit)],
      (hit) => hit.chunk_id,
      60,
    );
    const byId = new Map<string, KnowledgeHit>();
    for (const hit of [...keywordHits, ...vectorHits.map((item) => item.hit)]) {
      byId.set(hit.chunk_id, hit);
    }
    const ordered = [...fused.entries()].sort((a, b) => b[1] - a[1]);
    const fusedScores = normalizeScores(ordered.map((entry) => entry[1]));
    knowledgeHits = ordered
      .map((entry, index) => {
        const hit = byId.get(entry[0]);
        return hit
          ? knowledgeToHit(hit, fusedScores[index], input.access.tenantId, Boolean(input.includeContent))
          : null;
      })
      .filter((hit): hit is RetrievalHit => hit !== null);
  }

  const memoryHits: RetrievalHit[] = [];
  if (input.includeMemory) {
    const recalled = await recallMemories({
      tenantId: input.access.tenantId,
      userId: input.access.userId,
      orgId: input.access.orgIds[0] ?? null,
      orgAllowed: input.access.orgIds.length > 0,
      sessionId: input.sessionId ?? null,
      scenarioKey: input.scenarioKey ?? null,
      query,
      topK,
      sensitivityMax,
    });
    for (const item of recalled) {
      if (input.memoryKinds && item.memory.kind && !input.memoryKinds.includes(item.memory.kind)) {
        continue;
      }
      memoryHits.push({
        ref: `mem:${item.memory.id}`,
        kind: 'memory',
        title: '长期记忆',
        locator: item.memory.kind,
        score: Math.max(0, Math.min(1, item.score)),
        snippet: safeSnippet(item.memory.content, input.access.tenantId),
        content_hash: item.memory.content_hash,
        memory_id: item.memory.id,
        metadata: { scope: item.memory.scope, kind: item.memory.kind },
      });
    }
  }

  const hits = [...knowledgeHits, ...memoryHits]
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
  const latency = Date.now() - started;

  await auditRetrieval({
    tenantId: input.access.tenantId,
    userId: input.access.userId,
    mode: effective,
    query,
    kbIds: kbIds ?? null,
    hits: hits.length,
    degraded,
    latencyMs: latency,
    sensitivityMax,
  });

  return {
    mode: effective,
    degraded,
    partial: false,
    hits,
    latency_ms: latency,
  };
}

/** 检索命中转引用来源（只允许服务端生成 ref） */
export function toCitationSource(hit: RetrievalHit): CitationSource {
  return {
    ref: hit.ref,
    kind: hit.kind,
    title: hit.title,
    locator: hit.locator,
    hash: hit.content_hash,
  };
}

/** 渲染为不可信数据块正文：每条带 [ref] 前缀，便于模型引用 */
export function renderRetrievalBlock(hits: RetrievalHit[]): string {
  return hits
    .map((hit) => {
      const locator = hit.locator ? `（${hit.locator}）` : '';
      return `[${hit.ref}] ${hit.title}${locator}\n${hit.snippet}`;
    })
    .join('\n\n');
}

export interface ResolvedCitation {
  ref: string;
  kind: 'knowledge' | 'memory';
  title: string;
  locator?: string;
  snippet?: string;
  content?: string;
  deleted?: boolean;
}

/**
 * 引用溯源：重新做一次 ACL 校验（检索时有权限 ≠ 现在仍有）。
 * 无权限返回 null（路由层映射 404，不泄露存在性）。
 */
export async function resolveCitation(input: {
  access: RetrievalAccessContext;
  ref: string;
  includeContent?: boolean;
}): Promise<ResolvedCitation | null> {
  const ref = String(input.ref ?? '');
  if (ref.startsWith('mem:')) {
    const memory = await getVisibleMemory({
      tenantId: input.access.tenantId,
      id: ref.slice(4),
      actorId: input.access.userId,
      isAdmin: input.access.roles.includes('admin'),
    });
    if (!memory) return null;
    if (sensitivityRank(memory.sensitivity) > sensitivityRank(input.access.clearance)) return null;
    return {
      ref,
      kind: 'memory',
      title: '长期记忆',
      locator: memory.kind,
      snippet: '来自你的长期记忆',
    };
  }

  const parts = ref.split(':');
  if (parts.length !== 4 || parts[0] !== 'kb') return null;
  const [, kbId, documentId, chunkId] = parts;
  const hit = await getAccessibleChunk({
    access: input.access,
    kbId,
    documentId,
    chunkId,
  });
  if (hit) {
    return {
      ref,
      kind: 'knowledge',
      title: hit.title,
      locator: locatorOf(hit.metadata),
      snippet: safeSnippet(hit.content, input.access.tenantId),
      ...(input.includeContent ? { content: hit.content } : {}),
    };
  }

  // 已删除的 chunk：仅在确认存在于本租户时返回“来源已删除”
  const { rows } = await queryDb<{ deleted_at: Date | string | null }>(
    `SELECT deleted_at FROM kernel_knowledge_chunks WHERE id = $1 AND tenant_id = $2 LIMIT 1`,
    [chunkId, input.access.tenantId],
  );
  if (rows[0] && rows[0].deleted_at) {
    return { ref, kind: 'knowledge', title: '来源已删除', deleted: true };
  }
  return null;
}

/** 供调用方估算检索块的 token 数 */
export function retrievalBlockTokens(hits: RetrievalHit[]): number {
  return hits.reduce((total, hit) => total + estimateTokens(hit.snippet) + 8, 0);
}
