-- 005: 上传文件对象（工作流/Agent 的多模态输入）
-- 只存元信息 + 存储引用，二进制落 FILE_STORAGE_DIR 下的磁盘，不进数据库。
-- 幂等：可重复执行。

CREATE TABLE IF NOT EXISTS public.file_objects (
  id TEXT PRIMARY KEY,
  owner_type TEXT NOT NULL DEFAULT 'user',   -- user | agent | workflow_run
  owner_id TEXT,
  filename TEXT NOT NULL,                    -- 已 sanitize 的展示名
  mime TEXT NOT NULL,                        -- 经魔数校验后的真实类型
  size_bytes BIGINT NOT NULL,
  sha256 TEXT NOT NULL,
  storage_kind TEXT NOT NULL DEFAULT 'local', -- local | s3（后续扩展）
  storage_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',      -- ready | deleted
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_file_objects_owner
  ON public.file_objects (owner_type, owner_id);

CREATE INDEX IF NOT EXISTS idx_file_objects_sha
  ON public.file_objects (sha256);

CREATE INDEX IF NOT EXISTS idx_file_objects_expires
  ON public.file_objects (expires_at)
  WHERE status = 'ready';
