-- =============================================================================
-- 033_kernel_external_connections.sql
-- 外部确定性系统适配器（内核层，无行业词 / 无厂商词）：
--   1) 外部连接登记：协议、端点参数、凭据「引用」，不存明文密钥；
--   2) 连接按租户隔离：同一 key 在不同租户下互不可见；
--   3) 全部幂等，可被 `pnpm run db:init` 重复执行（不使用函数/触发器）。
--
-- 约定：
--   * config 只放非敏感连接参数（host / port / base_url / 超时 / 返回结构期望等）；
--   * credential_ref 只允许 `env:NAME` 形式，运行期从环境变量取值，
--     值不落库、不进日志、不出现在错误详情里；
--   * 生产环境请用独立的只读/最小权限账号提供该环境变量。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_external_connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  -- http | modbus-tcp
  protocol TEXT NOT NULL,
  -- 非敏感连接参数（JSON）
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- 凭据引用：env:NAME（只存引用，不存明文）
  credential_ref TEXT,
  description TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT kernel_external_connections_protocol_chk
    CHECK (protocol IN ('http', 'modbus-tcp'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_kernel_external_connections_tenant_key
  ON public.kernel_external_connections (tenant_id, key);

CREATE INDEX IF NOT EXISTS idx_kernel_external_connections_enabled
  ON public.kernel_external_connections (tenant_id, enabled);
