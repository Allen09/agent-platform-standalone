-- =============================================================================
-- 044_kernel_pgvector.sql（可选迁移）
--
-- 放在 migrations/optional/ 下，`pnpm db:init` 不会自动执行（只扫描 migrations/ 根目录）。
-- 仅当目标库确认可用 pgvector 扩展时手动执行：
--   psql "$DATABASE_URL" -f migrations/optional/044_kernel_pgvector.sql
--
-- 编号说明：主线 042 已被 kernel_external_resilience 占用，043 由规划器保留，
-- 本可选迁移使用 044，避免与主迁移台账冲突。
--
-- 说明：
--   * 主方案（041）使用 REAL[] + 应用侧余弦，不依赖任何扩展；
--   * 本迁移只追加 vector 列与 HNSW 索引，不改主表语义；
--   * 切换向量后端：RETRIEVAL_VECTOR_BACKEND=pgvector（后续实现），
--     过渡期应用侧可双写 embedding 与 embedding_vec。
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS vector;

ALTER TABLE public.kernel_knowledge_chunks
  ADD COLUMN IF NOT EXISTS embedding_vec vector(768);

ALTER TABLE public.kernel_memories
  ADD COLUMN IF NOT EXISTS embedding_vec vector(768);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_vec
  ON public.kernel_knowledge_chunks USING hnsw (embedding_vec vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_kernel_memories_vec
  ON public.kernel_memories USING hnsw (embedding_vec vector_cosine_ops);
