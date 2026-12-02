// MCP 连接类工具的统一执行入口（供 /api/v1/mcp/tools/:id/execute 与对话工具循环复用）
import { queryDb } from './db';

export interface McpToolRow {
  id: string;
  name: string;
  description?: string | null;
  source_service?: string | null;
  status?: string | null;
  input_schema?: unknown;
}

export interface McpToolExecution {
  executed: boolean;
  result: unknown;
  error?: string;
}

/** 连接查询依赖（默认走全局连接池；测试注入假实现） */
export type McpQueryFn = (
  text: string,
  params?: unknown[],
) => Promise<{ rows: unknown[] }>;

/**
 * 执行一个归属于 MCP 连接的工具。
 * 当前尚未接入真实 MCP 客户端，连接就绪时返回可读的桩错误；接入 SDK 后在此替换为真实调用。
 */
export async function executeMcpConnectionTool(
  tool: McpToolRow,
  inputArgs: Record<string, unknown>,
  query: McpQueryFn = queryDb,
): Promise<McpToolExecution> {
  if (tool.status && tool.status !== 'enabled') {
    return { executed: false, result: null, error: '工具已禁用，无法执行' };
  }
  const sourceService = String(tool.source_service || '').trim();
  if (!sourceService || sourceService === 'mechanism') {
    return { executed: false, result: null, error: '该工具不属于 MCP 连接，无法在对话中直接执行' };
  }

  const connRes = await query(
    'SELECT id, status, transport, url FROM mcp_connections WHERE name = $1 LIMIT 1',
    [sourceService],
  );
  if (connRes.rows.length === 0) {
    return {
      executed: false,
      result: null,
      error: `未找到所属 MCP 连接「${sourceService}」，请先在连接管理中配置`,
    };
  }
  const conn = connRes.rows[0] as { status: string };
  if (conn.status !== 'connected') {
    return {
      executed: false,
      result: null,
      error: `所属 MCP 连接「${sourceService}」当前状态为 ${conn.status}，未就绪，请先检查连接`,
    };
  }

  return {
    executed: false,
    result: null,
    error: `工具「${tool.name}」的 MCP 客户端调用尚未接入（收到 ${Object.keys(inputArgs || {}).length} 个参数），当前为桩实现。`,
  };
}

/** 把 mcp_tools.input_schema 归一化为 JSON Schema（兼容参数数组与标准对象两种写法） */
export function toToolJsonSchema(schema: unknown): Record<string, unknown> {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    return schema as Record<string, unknown>;
  }
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  if (Array.isArray(schema)) {
    for (const item of schema) {
      if (!item || typeof item !== 'object') continue;
      const p = item as { name?: string; type?: string; required?: boolean; description?: string };
      if (!p.name) continue;
      properties[p.name] = {
        type: p.type || 'string',
        ...(p.description ? { description: p.description } : {}),
      };
      if (p.required) required.push(p.name);
    }
  }
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}
