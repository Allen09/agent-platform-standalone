-- =============================================================================
-- 042_kernel_external_resilience.sql
-- P2.2 通用外部连接：连通性测试状态、熔断状态、失败死信。
--
-- 约定：
--   * 复用 033/040 已建的 kernel_external_connections（协议 + 连接参数 + 凭据引用）；
--   * 本迁移只补「运维状态」列与死信表，不改凭据存储方式；
--   * 全部幂等，可被 `pnpm run db:init` 重复执行（不使用函数/触发器）。
-- =============================================================================

ALTER TABLE public.kernel_external_connections
  ADD COLUMN IF NOT EXISTS last_test_at TIMESTAMPTZ;
ALTER TABLE public.kernel_external_connections
  ADD COLUMN IF NOT EXISTS last_test_ok BOOLEAN;
ALTER TABLE public.kernel_external_connections
  ADD COLUMN IF NOT EXISTS last_test_error TEXT;
ALTER TABLE public.kernel_external_connections
  ADD COLUMN IF NOT EXISTS last_test_latency_ms INTEGER;
ALTER TABLE public.kernel_external_connections
  ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.kernel_external_connections
  ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMPTZ;
ALTER TABLE public.kernel_external_connections
  ADD COLUMN IF NOT EXISTS circuit_open_until TIMESTAMPTZ;

-- 040 已允许 postgres；这里再兜底一次，保证全新库/旧库都一致。
ALTER TABLE public.kernel_external_connections
  DROP CONSTRAINT IF EXISTS kernel_external_connections_protocol_chk;
ALTER TABLE public.kernel_external_connections
  ADD CONSTRAINT kernel_external_connections_protocol_chk
  CHECK (protocol IN ('http', 'modbus-tcp', 'postgres'));

-- 失败死信：熔断打开或重试耗尽时落一条，支持人工重放/丢弃。
CREATE TABLE IF NOT EXISTS public.kernel_external_dead_letters (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  connection_id   TEXT NOT NULL,
  -- 连接可能被删除，保留 key/protocol 快照便于排查
  connection_key  TEXT,
  protocol        TEXT NOT NULL,
  operation       TEXT NOT NULL,
  -- 已脱敏的请求载荷（敏感键替换为 [redacted]，不落明文凭据）
  payload         JSONB,
  error_code      TEXT NOT NULL,
  error_message   TEXT,
  attempts        INTEGER NOT NULL DEFAULT 1,
  -- open | replayed | discarded
  status          TEXT NOT NULL DEFAULT 'open',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at     TIMESTAMPTZ,
  resolved_by     TEXT
);

CREATE INDEX IF NOT EXISTS idx_external_dead_letters_tenant
  ON public.kernel_external_dead_letters (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_external_dead_letters_connection
  ON public.kernel_external_dead_letters (tenant_id, connection_id, created_at DESC);
