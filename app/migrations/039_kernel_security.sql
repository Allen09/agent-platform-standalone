-- =============================================================================
-- 039_kernel_security.sql
-- P1.2 凭据集中保管：加密凭据与版本表。
--
-- 约定：
--   * 全部幂等，可被 `pnpm run db:init` 重复执行；
--   * 不建函数/触发器（db:init 按分号切分）；
--   * 只存密文（AES-256-GCM），明文永不落库；
--   * 版本表保留宽限期内的旧版本，退役只打 retired_at，不物理删除。
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.kernel_secrets (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL DEFAULT 't-default',
  key             TEXT NOT NULL,
  purpose         TEXT,
  provider        TEXT NOT NULL DEFAULT 'local',
  current_version INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'active',
  rotation_days   INTEGER,
  last_rotated_at TIMESTAMPTZ,
  next_rotate_at  TIMESTAMPTZ,
  created_by      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kernel_secrets_tenant_key
  ON public.kernel_secrets (tenant_id, key);

CREATE INDEX IF NOT EXISTS idx_kernel_secrets_rotation
  ON public.kernel_secrets (next_rotate_at);

CREATE TABLE IF NOT EXISTS public.kernel_secret_versions (
  id          TEXT PRIMARY KEY,
  secret_id   TEXT NOT NULL REFERENCES public.kernel_secrets (id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  alg         TEXT NOT NULL DEFAULT 'aes-256-gcm',
  key_id      TEXT NOT NULL,
  nonce       BYTEA NOT NULL,
  ciphertext  BYTEA NOT NULL,
  fingerprint TEXT NOT NULL,
  created_by  TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  retired_at  TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kernel_secret_versions_secret_version
  ON public.kernel_secret_versions (secret_id, version);

CREATE INDEX IF NOT EXISTS idx_kernel_secret_versions_retired
  ON public.kernel_secret_versions (secret_id, retired_at);
