// 智能体对话工具集：把智能体配置的「内置工具 + MCP 工具」转成 OpenAI tools，并负责执行
import { queryDb } from './db';
import { executeCode } from './code-exec';
import { getFileRow, putFile, readFileBytes } from './files';
import { executeMcpConnectionTool, toToolJsonSchema, type McpToolRow } from './mcp-execute';

export interface AgentToolContext {
  userId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
}

export interface AgentToolSet {
  tools: unknown[];
  /** 返回给模型的工具结果（字符串，已截断） */
  execute: (name: string, rawArgs: string) => Promise<string>;
}

const MAX_TEXT_CHARS = 20000;
const MAX_RESULT_CHARS = 8000;

function clip(text: string, max = MAX_RESULT_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…（已截断）` : text;
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function previewUrl(fileId: string): string {
  return `/api/v1/files/${fileId}`;
}

function isBinaryMime(mime: string): boolean {
  if (mime.startsWith('text/')) return false;
  return !/^(application\/(json|xml|x-yaml|javascript)|image\/svg\+xml)/.test(mime);
}

interface BuiltinToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run: (args: Record<string, unknown>, ctx: AgentToolContext) => Promise<unknown>;
}

const BUILTIN_TOOL_DEFS: BuiltinToolDef[] = [
  {
    name: 'read',
    description: '读取平台中的文本文件内容（按 file_id）',
    parameters: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: '文件 ID' },
        max_chars: { type: 'number', description: '最多返回的字符数，默认 20000' },
      },
      required: ['file_id'],
    },
    async run(args) {
      const fileId = String(args.file_id || '').trim();
      if (!fileId) return { error: '缺少 file_id' };
      const row = await getFileRow(fileId);
      if (!row) return { error: `文件不存在或已删除：${fileId}` };
      if (isBinaryMime(row.mime)) {
        return {
          error: '该文件不是文本文件，请使用 preview 工具获取预览链接',
          file_id: row.id,
          filename: row.filename,
          mime: row.mime,
        };
      }
      const bytes = await readFileBytes(row);
      const max = Number(args.max_chars);
      const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : MAX_TEXT_CHARS;
      return {
        file_id: row.id,
        filename: row.filename,
        mime: row.mime,
        content: clip(bytes.toString('utf8'), limit),
      };
    },
  },
  {
    name: 'edit',
    description: '创建或覆盖平台文本文件，返回新的 file_id',
    parameters: {
      type: 'object',
      properties: {
        filename: { type: 'string', description: '文件名，如 report.md' },
        content: { type: 'string', description: '文件完整文本内容' },
      },
      required: ['content'],
    },
    async run(args, ctx) {
      const content = String(args.content ?? '');
      if (!content.trim()) return { error: 'content 不能为空' };
      const filename = String(args.filename || 'agent-output.md').trim() || 'agent-output.md';
      const ref = await putFile({
        buffer: Buffer.from(content, 'utf8'),
        filename,
        declaredMime: 'text/plain',
        ownerType: 'agent',
        ownerId: ctx.agentId ?? null,
        createdBy: ctx.userId ?? null,
      });
      return {
        file_id: ref.file_id,
        filename: ref.filename,
        size_bytes: ref.size_bytes,
        preview_url: previewUrl(ref.file_id),
      };
    },
  },
  {
    name: 'terminal',
    description: '在沙箱中运行 Python 或 JavaScript 代码，返回 stdout/stderr',
    parameters: {
      type: 'object',
      properties: {
        language: { type: 'string', enum: ['python', 'javascript'], description: '脚本语言' },
        code: { type: 'string', description: '要执行的代码' },
      },
      required: ['language', 'code'],
    },
    async run(args) {
      const language = String(args.language || 'javascript');
      const code = String(args.code || '');
      const r = await executeCode({ language, code, context: {}, inputs: {} });
      return {
        ok: r.ok,
        stdout: clip(r.stdout),
        stderr: clip(r.stderr),
        ...(r.ok ? { output: r.output } : { code: r.code, message: r.message }),
      };
    },
  },
  {
    name: 'preview',
    description: '获取文件在平台中的预览链接',
    parameters: {
      type: 'object',
      properties: {
        file_id: { type: 'string', description: '文件 ID' },
      },
      required: ['file_id'],
    },
    async run(args) {
      const fileId = String(args.file_id || '').trim();
      if (!fileId) return { error: '缺少 file_id' };
      const row = await getFileRow(fileId);
      if (!row) return { error: `文件不存在或已删除：${fileId}` };
      return {
        file_id: row.id,
        filename: row.filename,
        mime: row.mime,
        url: previewUrl(row.id),
      };
    },
  },
];

function sanitizeToolName(name: string, index: number): string {
  const base = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'tool';
  return `mcp_${index}_${base}`;
}

/**
 * 根据智能体配置构建工具集：
 * - builtin_tools：内置工具白名单（read/edit/terminal/preview）
 * - mcp_servers：MCP 连接 id 列表，展开为该连接下已启用的工具
 */
export async function buildAgentToolSet(
  config: { mcp_servers?: string[]; builtin_tools?: string[] },
  ctx: AgentToolContext,
): Promise<AgentToolSet> {
  const tools: unknown[] = [];
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();

  const builtinKeys = Array.isArray(config.builtin_tools) ? config.builtin_tools : [];
  for (const key of builtinKeys) {
    const def = BUILTIN_TOOL_DEFS.find((d) => d.name === key);
    if (!def) continue;
    tools.push({
      type: 'function',
      function: {
        name: def.name,
        description: def.description,
        parameters: def.parameters,
      },
    });
    handlers.set(def.name, (args) => def.run(args, ctx));
  }

  const connectionIds = Array.isArray(config.mcp_servers)
    ? config.mcp_servers.filter((id): id is string => typeof id === 'string' && !!id.trim())
    : [];
  if (connectionIds.length > 0) {
    let names: string[] = [];
    try {
      const connRes = await queryDb<{ name: string }>(
        'SELECT name FROM mcp_connections WHERE id = ANY($1::text[])',
        [connectionIds],
      );
      names = connRes.rows.map((r) => String(r.name));
    } catch {
      names = [];
    }

    let toolRows: McpToolRow[] = [];
    try {
      const toolRes = await queryDb<McpToolRow>(
        `SELECT id, name, description, source_service, status, input_schema
           FROM mcp_tools
          WHERE status = 'enabled'
            AND (connection_id = ANY($1::text[]) OR source_service = ANY($2::text[]))
          ORDER BY name`,
        [connectionIds, names],
      );
      toolRows = toolRes.rows;
    } catch {
      toolRows = [];
    }

    toolRows.forEach((tool, index) => {
      const toolName = sanitizeToolName(String(tool.name || tool.id), index);
      tools.push({
        type: 'function',
        function: {
          name: toolName,
          description: String(tool.description || `MCP 工具：${tool.name}`),
          parameters: toToolJsonSchema(tool.input_schema),
        },
      });
      handlers.set(toolName, (args) => executeMcpConnectionTool(tool, args));
    });
  }

  return {
    tools,
    async execute(name: string, rawArgs: string): Promise<string> {
      const handler = handlers.get(name);
      if (!handler) {
        return JSON.stringify({ error: `未知工具：${name}` });
      }
      try {
        const result = await handler(parseArgs(rawArgs));
        return clip(JSON.stringify(result ?? null));
      } catch (err) {
        return JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  };
}
