import { assertTablesExist } from "@/lib/db";

/**
 * 运行时只读校验：市场表由 `pnpm run db:init` 创建。
 * - marketplace_items：市场条目
 * - marketplace_installs：安装记录
 */
let schemaReady = false;

export async function ensureMarketplaceSchema(): Promise<void> {
  if (schemaReady) return;
  await assertTablesExist(["marketplace_items", "marketplace_installs"]);
  schemaReady = true;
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