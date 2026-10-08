import { getDbPool } from "@/lib/db";

/**
 * 技能/工具市场 —— 迁移（幂等，沿用 ensureSchema 风格）
 * - marketplace_items：市场条目（一次发布一条，同 kind+source_id 同时仅一条 listed）
 * - marketplace_installs：谁安装了什么（item_id+installer_id 下同时仅一条 installed）
 */
export async function ensureMarketplaceSchema(): Promise<void> {
  const pool = getDbPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.marketplace_items (
      id text PRIMARY KEY,
      kind text NOT NULL,
      source_id text NOT NULL,
      name text NOT NULL,
      description text,
      category text,
      tags jsonb,
      icon text,
      publisher_id text,
      publisher_name text,
      version text,
      payload_snapshot jsonb,
      install_count integer NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'listed',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      delisted_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS idx_mi_kind ON public.marketplace_items(kind);
    CREATE INDEX IF NOT EXISTS idx_mi_status ON public.marketplace_items(status);
    CREATE INDEX IF NOT EXISTS idx_mi_category ON public.marketplace_items(category);
    CREATE INDEX IF NOT EXISTS idx_mi_source ON public.marketplace_items(kind, source_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mi_listed_unique
      ON public.marketplace_items(kind, source_id) WHERE status = 'listed';

    CREATE TABLE IF NOT EXISTS public.marketplace_installs (
      id text PRIMARY KEY,
      item_id text NOT NULL REFERENCES public.marketplace_items(id) ON DELETE CASCADE,
      installer_id text NOT NULL,
      installer_name text,
      installed_kind text,
      installed_resource_id text,
      status text NOT NULL DEFAULT 'installed',
      created_at timestamptz NOT NULL DEFAULT now(),
      uninstalled_at timestamptz
    );
    CREATE INDEX IF NOT EXISTS idx_installs_item ON public.marketplace_installs(item_id);
    CREATE INDEX IF NOT EXISTS idx_installs_installer ON public.marketplace_installs(installer_id);
    -- 收入型资源（技能/工具）同一用户对同一条目仅一条 installed（幂等）；
    -- workflow_template 允许多次实例化（每次新生成工作流，故排除在唯一索引之外）
    -- 兼容旧批次索引：若旧索引定义不含 installed_kind，先重建以允许模板多实例化
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'idx_installs_unique_active'
          AND indexdef NOT LIKE '%installed_kind%'
      ) THEN
        DROP INDEX public.idx_installs_unique_active;
      END IF;
    END $$;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_installs_unique_active
      ON public.marketplace_installs(item_id, installer_id)
      WHERE status = 'installed' AND installed_kind IN ('skill', 'mcp_tool');
  `);
}

/** 生成市场条目 / 安装记录 id */
export function genMarketId(prefix = "mi"): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

/** 市场条目类型（kind 已预留 workflow_template） */
export type MarketKind = "skill" | "mcp_tool" | "workflow_template";

export interface MarketplaceItemRow {
  id: string;
  kind: MarketKind;
  source_id: string;
  name: string;
  description: string;
  category: string;
  tags: string[];
  icon: string;
  publisher_id: string;
  publisher_name: string;
  version: string;
  payload_snapshot: Record<string, unknown>;
  install_count: number;
  status: "listed" | "delisted";
  created_at: string;
  updated_at: string;
  delisted_at: string | null;
}