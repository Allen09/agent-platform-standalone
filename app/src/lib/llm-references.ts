/**
 * LLM 模型删除引用保护（纯函数 + DB 查询辅助）。
 *
 * 结构化引用（默认始终检查）：
 *   - LLM 节点的 data.model_alias 命中该模型所属别名；
 *   - LLM 节点的 data.model_id / data.model_name 直接命中模型。
 *
 * 自由文本引用（严格模式，环境变量 LLM_DELETE_STRICT_REFS=1/true/on 开启）：
 *   - 扫描工作流节点里提示词类字段（prompt / system_prompt / prompt_template /
 *     user_prompt / instruction(s) / system / template / messages 的 content）；
 *   - 扫描 chat_sessions.system_prompt；
 *   - 按模型名/别名做"精确 token + 词边界"匹配，避免 fastest 命中 fast 这类误伤。
 *   严格模式下命中即返回 409 并列出工作流/字段/片段；关闭时行为与旧版完全一致。
 */
import { queryDb } from '@/lib/db';

export interface LlmGraphRow {
  id: string;
  name?: string | null;
  graph_json?: unknown;
}

export interface LlmReference {
  workflow_id: string;
  workflow_name: string | null;
  node_id: string;
  node_label: string | null;
  via: 'alias' | 'model_id' | 'model_name';
}

export interface LlmFreeTextHit {
  workflow_id: string;
  workflow_name: string | null;
  node_id: string;
  node_label: string | null;
  /** 字段路径，如 nodes[0].data.prompt 或 chat_sessions.system_prompt */
  field: string;
  /** 命中的模型名/别名 token */
  matched: string;
  /** 命中位置前后各 40 字的片段（换行压成空格） */
  snippet: string;
  source: 'workflow' | 'chat_session';
}

interface GraphNodeLike {
  id?: string;
  type?: string;
  data?: Record<string, unknown>;
}

/** 严格模式开关：默认关闭，保持既有删除行为 */
export function strictFreeTextRefsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.LLM_DELETE_STRICT_REFS ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

/** 提示词类自由文本字段（只有这些键的字符串会被扫描，避免 label/description 等误伤） */
const FREE_TEXT_KEY = /^(prompt|system_prompt|prompt_template|user_prompt|instruction|instructions|system|template|messages|content|text)$/i;

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 精确 token 匹配：前后都不能紧邻 token 字符 [A-Za-z0-9_-]。
 * 例：token "fast" 不会命中 "fastest"/"breakfast"；token "llm-pro" 不会命中 "llm-pro-max"。
 * 中文等非 ASCII 字符不算 token 字符，因此中文模型名可以在中文句子里正常命中。
 */
export function tokenPattern(token: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'gi');
}

function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 40);
  const end = Math.min(text.length, index + length + 40);
  const raw = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${raw}${end < text.length ? '…' : ''}`;
}

interface FreeTextField {
  field: string;
  text: string;
}

/** 递归收集节点 data 里的提示词类字段 */
function collectFreeTextFields(
  value: Record<string, unknown>,
  prefix: string,
  out: FreeTextField[],
): void {
  for (const [key, raw] of Object.entries(value)) {
    const field = `${prefix}.${key}`;
    if (typeof raw === 'string') {
      if (FREE_TEXT_KEY.test(key)) out.push({ field, text: raw });
      continue;
    }
    if (Array.isArray(raw)) {
      raw.forEach((item, index) => {
        if (typeof item === 'string') {
          if (FREE_TEXT_KEY.test(key)) out.push({ field: `${field}[${index}]`, text: item });
          return;
        }
        if (item && typeof item === 'object') {
          // messages: [{ role, content }]
          for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
            if (typeof v === 'string' && (k === 'content' || k === 'text')) {
              out.push({ field: `${field}[${index}].${k}`, text: v });
            }
          }
        }
      });
      continue;
    }
    if (raw && typeof raw === 'object') {
      collectFreeTextFields(raw as Record<string, unknown>, field, out);
    }
  }
}

function unwrapGraph(graph: unknown): { nodes: GraphNodeLike[] } {
  if (!graph || typeof graph !== 'object') return { nodes: [] };
  const obj = graph as Record<string, unknown>;
  // 兼容历史脏数据：图被意外封一层响应信封 { data: { graph_json } }
  if (Array.isArray(obj.nodes)) return { nodes: obj.nodes as GraphNodeLike[] };
  if (obj.data && typeof obj.data === 'object') {
    const inner = obj.data as Record<string, unknown>;
    if (inner.graph_json) return unwrapGraph(inner.graph_json);
    if (Array.isArray(inner.nodes)) return { nodes: inner.nodes as GraphNodeLike[] };
  }
  if (obj.graph_json) return unwrapGraph(obj.graph_json);
  return { nodes: [] };
}

export function collectAliasNamesForModel(
  aliasRows: Array<Record<string, unknown>>,
  modelId: string,
): string[] {
  const names: string[] = [];
  for (const row of aliasRows) {
    const models = row.models;
    if (!Array.isArray(models)) continue;
    const hit = models.some((m) => {
      if (!m || typeof m !== 'object') return false;
      return String((m as Record<string, unknown>).model_id ?? '') === modelId;
    });
    if (hit && row.alias) names.push(String(row.alias));
  }
  return names;
}

export function findLlmReferencesInGraph(
  graph: unknown,
  opts: { modelId: string; modelName?: string | null; aliasNames: string[] },
): Array<Omit<LlmReference, 'workflow_id' | 'workflow_name'>> {
  const refs: Array<Omit<LlmReference, 'workflow_id' | 'workflow_name'>> = [];
  const aliasSet = new Set(opts.aliasNames);
  const { nodes } = unwrapGraph(graph);
  for (const node of nodes) {
    const data = node.data;
    if (!data || typeof data !== 'object') continue;
    const nodeId = String(node.id ?? '');
    const nodeLabel = data.label === undefined || data.label === null ? null : String(data.label);
    const alias = data.model_alias;
    if (typeof alias === 'string' && alias && aliasSet.has(alias)) {
      refs.push({ node_id: nodeId, node_label: nodeLabel, via: 'alias' });
      continue;
    }
    if (String(data.model_id ?? '') === opts.modelId) {
      refs.push({ node_id: nodeId, node_label: nodeLabel, via: 'model_id' });
      continue;
    }
    if (opts.modelName && String(data.model_name ?? '') === opts.modelName) {
      refs.push({ node_id: nodeId, node_label: nodeLabel, via: 'model_name' });
    }
  }
  return refs;
}

export function scanWorkflowRows(
  rows: LlmGraphRow[],
  opts: { modelId: string; modelName?: string | null; aliasNames: string[] },
): LlmReference[] {
  const refs: LlmReference[] = [];
  for (const row of rows) {
    const found = findLlmReferencesInGraph(row.graph_json, opts);
    for (const ref of found) {
      refs.push({
        workflow_id: row.id,
        workflow_name: row.name ?? null,
        ...ref,
      });
    }
  }
  return refs;
}

function uniqueTokens(values: Array<string | null | undefined>): string[] {
  const out: string[] = [];
  for (const value of values) {
    const token = String(value ?? '').trim();
    // 单字符 token 误伤率过高，不参与自由文本扫描
    if (token.length < 2) continue;
    if (!out.some((t) => t.toLowerCase() === token.toLowerCase())) out.push(token);
  }
  return out;
}

export function findFreeTextReferencesInGraph(
  graph: unknown,
  opts: { modelName?: string | null; aliasNames: string[] },
): Array<Omit<LlmFreeTextHit, 'workflow_id' | 'workflow_name' | 'source'>> {
  const tokens = uniqueTokens([opts.modelName, ...opts.aliasNames]);
  const hits: Array<Omit<LlmFreeTextHit, 'workflow_id' | 'workflow_name' | 'source'>> = [];
  if (tokens.length === 0) return hits;
  const { nodes } = unwrapGraph(graph);
  nodes.forEach((node, index) => {
    const data = node.data;
    if (!data || typeof data !== 'object') return;
    const fields: FreeTextField[] = [];
    collectFreeTextFields(data, `nodes[${index}].data`, fields);
    const nodeId = String(node.id ?? '');
    const nodeLabel = data.label === undefined || data.label === null ? null : String(data.label);
    for (const { field, text } of fields) {
      for (const token of tokens) {
        for (const match of text.matchAll(tokenPattern(token))) {
          hits.push({
            node_id: nodeId,
            node_label: nodeLabel,
            field,
            matched: token,
            snippet: snippetAround(text, match.index ?? 0, match[0].length),
          });
          break; // 同一字段同一 token 只报一次
        }
      }
    }
  });
  return hits;
}

export function scanWorkflowFreeText(
  rows: LlmGraphRow[],
  opts: { modelName?: string | null; aliasNames: string[] },
): LlmFreeTextHit[] {
  const hits: LlmFreeTextHit[] = [];
  for (const row of rows) {
    for (const hit of findFreeTextReferencesInGraph(row.graph_json, opts)) {
      hits.push({
        workflow_id: row.id,
        workflow_name: row.name ?? null,
        source: 'workflow',
        ...hit,
      });
    }
  }
  return hits;
}

async function loadAliasNames(modelId: string): Promise<string[]> {
  try {
    const { rows } = await queryDb('SELECT alias, models FROM model_aliases');
    return collectAliasNamesForModel(rows as Array<Record<string, unknown>>, modelId);
  } catch {
    return [];
  }
}

/** DB 查询：某 LLM 模型是否仍被工作流引用（失败时返回空，保持正常删除行为） */
export async function findLlmModelReferences(modelId: string, modelName: string): Promise<LlmReference[]> {
  const aliasNames = await loadAliasNames(modelId);
  let graphRows: LlmGraphRow[] = [];
  try {
    const { rows } = await queryDb<LlmGraphRow>(
      'SELECT id, name, graph_json FROM workflows ORDER BY created_at DESC',
    );
    graphRows = rows;
  } catch {
    return [];
  }

  return scanWorkflowRows(graphRows, { modelId, modelName, aliasNames });
}

/**
 * 严格模式下的自由文本引用扫描（仅在工作流图 + 会话系统提示词里找模型名/别名）。
 * 查询失败时返回空，保持"引用保护失败不影响正常删除"的原则。
 */
export async function findLlmModelFreeTextReferences(
  modelId: string,
  modelName: string,
): Promise<LlmFreeTextHit[]> {
  const aliasNames = await loadAliasNames(modelId);
  const hits: LlmFreeTextHit[] = [];

  try {
    const { rows } = await queryDb<LlmGraphRow>(
      'SELECT id, name, graph_json FROM workflows ORDER BY created_at DESC',
    );
    hits.push(...scanWorkflowFreeText(rows, { modelName, aliasNames }));
  } catch {
    // 忽略：图数据不可用时不让删除流程因扫描失败而报错
  }

  try {
    const { rows } = await queryDb<{ id: string; title: string | null; system_prompt: string | null }>(
      `SELECT id, title, system_prompt FROM chat_sessions
        WHERE system_prompt IS NOT NULL AND length(system_prompt) > 0
        ORDER BY created_at DESC`,
    );
    const tokens = uniqueTokens([modelName, ...aliasNames]);
    for (const row of rows) {
      const text = String(row.system_prompt ?? '');
      for (const token of tokens) {
        for (const match of text.matchAll(tokenPattern(token))) {
          hits.push({
            workflow_id: row.id,
            workflow_name: row.title ?? null,
            node_id: '',
            node_label: null,
            field: 'chat_sessions.system_prompt',
            matched: token,
            snippet: snippetAround(text, match.index ?? 0, match[0].length),
            source: 'chat_session',
          });
          break;
        }
      }
    }
  } catch {
    // 忽略
  }

  return hits.slice(0, 100);
}
