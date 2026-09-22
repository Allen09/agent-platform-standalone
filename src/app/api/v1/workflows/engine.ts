import { queryDb } from '@/lib/db';
import { chatCompletion } from '@/lib/litellm';

// ========== 类型定义 ==========

export interface GraphNode {
  id: string;
  type: string;
  position?: { x: number; y: number };
  data: {
    label?: string;
    type?: string;
    // start
    input_vars?: Array<{ name: string; type: string; required?: boolean; default_value?: unknown }>;
    // llm
    model_alias?: string;
    prompt?: string;
    temperature?: number;
    // tool
    tool_id?: string;
    param_mapping?: Record<string, string>;
    // end
    output_expr?: string;
    // 通用
    error_strategy?: string;
    error_retry_count?: number;
    error_retry_interval?: number;
    [key: string]: unknown;
  };
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
  targetHandle?: string | null;
}

export interface GraphData {
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface NodeRunResult {
  nodeId: string;
  nodeType: string;
  status: 'success' | 'failed';
  input: unknown;
  output: unknown;
  error?: string;
  durationMs: number;
}

export interface RunResult {
  runId: string;
  status: 'success' | 'failed';
  finalOutput: unknown;
  errorMessage?: string;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  nodeResults: NodeRunResult[];
}

// ========== 工具函数 ==========

function genId(prefix: string) {
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

// 变量解析：{{node_id.field}} 或 {{input.xxx}}
function resolveVar(path: string, context: Record<string, unknown>): unknown {
  const keys = path.trim().split('.');
  let value: unknown = context;
  for (const key of keys) {
    if (value && typeof value === 'object' && key in (value as Record<string, unknown>)) {
      value = (value as Record<string, unknown>)[key];
    } else {
      return undefined;
    }
  }
  return value;
}

// 对字符串做模板替换
export function renderTemplate(str: string, context: Record<string, unknown>): string {
  return str.replace(/\{\{([^}]+)\}\}/g, (_match, path) => {
    const v = resolveVar(path, context);
    if (v === undefined || v === null) return `{{${path}}}`;
    return String(v);
  });
}

// 解析单个 {{...}} 表达式，若为完整单个变量则返回原始值
function evaluateExpr(expr: string, context: Record<string, unknown>): unknown {
  const trimmed = expr.trim();
  const m = trimmed.match(/^\{\{([^}]+)\}\}$/);
  if (m) {
    return resolveVar(m[1], context);
  }
  return renderTemplate(trimmed, context);
}

// ========== 图校验 ==========

export function validateGraph(graph: GraphData): string[] {
  const errors: string[] = [];
  const { nodes, edges } = graph;
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  // 检查 start 节点
  const startNodes = nodes.filter((n) => n.type === 'start');
  if (startNodes.length === 0) {
    errors.push('必须有且仅有一个 Start 节点（当前 0 个）');
  } else if (startNodes.length > 1) {
    errors.push(`必须有且仅有一个 Start 节点（当前 ${startNodes.length} 个）`);
  }

  // 检查 end 节点
  const endNodes = nodes.filter((n) => n.type === 'end');
  if (endNodes.length === 0) {
    errors.push('至少需要一个 End 节点');
  }

  // 线性校验：每个节点下游不超过 1 条边（不考虑条件分支）
  const outCount: Record<string, number> = {};
  for (const e of edges) {
    if (!nodeMap.has(e.source)) {
      errors.push(`边 ${e.id} 的源节点 ${e.source} 不存在`);
      continue;
    }
    if (!nodeMap.has(e.target)) {
      errors.push(`边 ${e.id} 的目标节点 ${e.target} 不存在`);
      continue;
    }
    outCount[e.source] = (outCount[e.source] || 0) + 1;
  }

  // 检查是否有分叉（线性链路要求每个节点最多 1 条出边）
  for (const [nodeId, count] of Object.entries(outCount)) {
    const node = nodeMap.get(nodeId);
    // condition / loop 等多分支节点暂不支持，允许有多个出边
    if (node && node.type !== 'condition' && node.type !== 'switch' && count > 1) {
      errors.push(`节点「${node.data.label || nodeId}」有 ${count} 条出边，当前仅支持线性链路（每个节点 1 条出边）`);
    }
  }

  // 支持的节点类型
  const supportedTypes = new Set(['start', 'end', 'llm', 'tool']);
  for (const node of nodes) {
    if (!supportedTypes.has(node.type)) {
      errors.push(`节点「${node.data.label || node.id}」类型 ${node.type} 当前版本不支持执行`);
    }
  }

  // 检查可达性：从 start 是否能到达 end
  if (startNodes.length === 1 && endNodes.length > 0) {
    const visited = new Set<string>();
    const stack = [startNodes[0].id];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const e of edges) {
        if (e.source === cur && nodeMap.has(e.target)) {
          stack.push(e.target);
        }
      }
    }
    const reachableEnd = endNodes.filter((e) => visited.has(e.id));
    if (reachableEnd.length === 0) {
      errors.push('Start 节点无法到达任何 End 节点，请检查连线');
    }
  }

  return errors;
}

// ========== 执行路径提取（线性） ==========

function getExecutionPath(graph: GraphData): string[] {
  const { nodes, edges } = graph;
  const startNode = nodes.find((n) => n.type === 'start');
  if (!startNode) return [];

  const path: string[] = [];
  let currentId: string | null = startNode.id;
  const visited = new Set<string>();

  while (currentId) {
    if (visited.has(currentId)) break; // 防环
    visited.add(currentId);
    path.push(currentId);

    const outEdges = edges.filter((e) => e.source === currentId);
    if (outEdges.length === 0) break;
    currentId = outEdges[0].target;
  }

  return path;
}

// ========== 节点执行 ==========

async function executeStartNode(
  node: GraphNode,
  input: Record<string, unknown>,
): Promise<{ output: Record<string, unknown> }> {
  const vars = node.data.input_vars || [];
  const output: Record<string, unknown> = {};

  for (const v of vars) {
    const name = v.name;
    if (input[name] !== undefined && input[name] !== '') {
      output[name] = input[name];
    } else if (v.default_value !== undefined && v.default_value !== '') {
      output[name] = v.default_value;
    } else if (v.required) {
      throw new Error(`必填参数「${name}」未提供`);
    } else {
      output[name] = '';
    }
  }

  return { output };
}

async function executeLlmNode(
  node: GraphNode,
  context: Record<string, unknown>,
): Promise<{ output: { output: string }; usage?: unknown }> {
  const promptTpl = node.data.prompt || '你好';
  const prompt = renderTemplate(promptTpl, context);
  const temperature = typeof node.data.temperature === 'number' ? node.data.temperature : 0.7;
  const modelAlias = node.data.model_alias || 'default-model';

  // model_alias 为 default-model 或空时，默认用 deepseek-chat
  // （简化：直接映射到网关模型，后续可接入模型别名表）
  let model = 'deepseek-chat';
  if (modelAlias && modelAlias !== 'default-model') {
    // 简单尝试按别名查物理模型；若未配置 fallback 到默认
    model = modelAlias;
  }

  const result = await chatCompletion(model, [
    { role: 'user', content: prompt },
  ], { temperature, max_tokens: 1024 });

  if (!result.success || !result.data) {
    throw new Error(result.error?.message || 'LLM 调用失败');
  }

  const content = result.data.content || '';
  return {
    output: { output: content },
    usage: result.data.usage,
  };
}

async function executeToolNode(
  node: GraphNode,
  context: Record<string, unknown>,
): Promise<{ output: unknown }> {
  const toolId = node.data.tool_id;
  if (!toolId) {
    throw new Error('Tool 节点未配置工具');
  }

  // 组装参数：param_mapping 的 value 是模板，做变量替换
  const paramMapping = node.data.param_mapping || {};
  const inputArgs: Record<string, unknown> = {};
  for (const [key, tpl] of Object.entries(paramMapping)) {
    if (typeof tpl === 'string') {
      // 若是单个 {{...}} 则返回原始值，否则字符串替换
      inputArgs[key] = evaluateExpr(tpl, context);
    } else {
      inputArgs[key] = tpl;
    }
  }

  // 调用工具执行接口（内部复用同一逻辑）
  const toolRes = await queryDb('SELECT * FROM mcp_tools WHERE id = $1', [toolId]);
  if (toolRes.rows.length === 0) {
    throw new Error(`工具不存在：${toolId}`);
  }
  const tool = toolRes.rows[0] as Record<string, unknown>;
  if (tool.status !== 'enabled') {
    throw new Error('工具已禁用');
  }

  // 找连接
  const sourceService = tool.source_service as string;
  const connRes = await queryDb(
    'SELECT id, status FROM mcp_connections WHERE name = $1 LIMIT 1',
    [sourceService],
  );
  if (connRes.rows.length === 0) {
    throw new Error(`未找到所属 MCP 连接「${sourceService}」`);
  }
  const conn = connRes.rows[0] as Record<string, unknown>;
  if (conn.status !== 'connected') {
    throw new Error(`所属 MCP 连接「${sourceService}」当前状态为 ${conn.status}，未就绪`);
  }

  throw new Error('MCP 工具客户端调用尚未接入');
}

async function executeEndNode(
  node: GraphNode,
  context: Record<string, unknown>,
  lastOutput: unknown,
): Promise<{ output: unknown }> {
  const expr = node.data.output_expr;
  if (!expr) {
    return { output: lastOutput };
  }
  return { output: evaluateExpr(expr, context) };
}

// ========== 主执行函数 ==========

export async function executeWorkflow(
  workflowId: string,
  graph: GraphData,
  triggerInput: Record<string, unknown> = {},
): Promise<RunResult> {
  const runId = genId('run');
  const startedAt = new Date();
  const nodeResults: NodeRunResult[] = [];

  // 初始校验
  const errors = validateGraph(graph);
  if (errors.length > 0) {
    const finishedAt = new Date();
    const errorMessage = errors.join('；');
    // 落库
    await queryDb(
      `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, error_message, started_at, finished_at, duration_ms)
       VALUES ($1, $2, 'failed', $3::jsonb, $4, $5, $6, $7)`,
      [runId, workflowId, JSON.stringify(triggerInput), errorMessage, startedAt, finishedAt, 0],
    );
    return {
      runId,
      status: 'failed',
      finalOutput: null,
      errorMessage,
      startedAt,
      finishedAt,
      durationMs: 0,
      nodeResults: [],
    };
  }

  // 插入运行记录
  await queryDb(
    `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, started_at)
     VALUES ($1, $2, 'running', $3::jsonb, $4)`,
    [runId, workflowId, JSON.stringify(triggerInput), startedAt],
  );

  const path = getExecutionPath(graph);
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  // 执行上下文：
  //   - 顶层平铺 Start 输出的所有变量（如 input、query 等），供 {{input}} 直接引用
  //   - 每个节点 id 对应其输出对象（如 { output: ... }），供 {{node_id.output}} 引用
  const context: Record<string, unknown> = {};
  let lastOutput: unknown = null;
  let runStatus: 'success' | 'failed' = 'success';
  let errorMessage: string | undefined;

  for (const nodeId of path) {
    const node = nodeMap.get(nodeId);
    if (!node) continue;

    const nodeStart = Date.now();
    const nodeRunId = genId('nrun');
    let nodeOutput: unknown = null;
    let nodeError: string | undefined;
    let nodeInput: unknown = null;
    let status: 'success' | 'failed' = 'success';

    try {
      if (node.type === 'start') {
        nodeInput = triggerInput;
        const r = await executeStartNode(node, triggerInput);
        nodeOutput = r.output;
        // Start 输出 = 合并默认值后的运行入参对象
        // 1) 平铺到 context 顶层，使 {{input}}、{{query}} 直接取值
        // 2) 也存到节点命名空间下，使 {{start_1.query}} 也能取值
        for (const [k, v] of Object.entries(r.output)) {
          if (!(k in context)) {
            context[k] = v;
          }
        }
        context[nodeId] = r.output;
      } else if (node.type === 'llm') {
        const promptTpl = node.data.prompt || '';
        const renderedPrompt = renderTemplate(promptTpl, context);
        nodeInput = {
          prompt_template: promptTpl,
          prompt: renderedPrompt,
          temperature: node.data.temperature,
          model_alias: node.data.model_alias,
        };
        const r = await executeLlmNode(node, context);
        nodeOutput = r.output;
        // LLM 输出是 { output: "文本" }，节点命名空间直接存该对象
        // 支持 {{llm-1.output}} 写法
        context[nodeId] = r.output;
      } else if (node.type === 'tool') {
        nodeInput = { tool_id: node.data.tool_id, param_mapping: node.data.param_mapping };
        const r = await executeToolNode(node, context);
        nodeOutput = r.output;
        context[nodeId] = r.output;
      } else if (node.type === 'end') {
        nodeInput = { output_expr: node.data.output_expr };
        const r = await executeEndNode(node, context, lastOutput);
        nodeOutput = r.output;
        context[nodeId] = r.output;
      } else {
        throw new Error(`不支持的节点类型：${node.type}`);
      }

      lastOutput = (nodeOutput as Record<string, unknown>)?.output ?? nodeOutput;
    } catch (err) {
      status = 'failed';
      runStatus = 'failed';
      nodeError = err instanceof Error ? err.message : String(err);
      errorMessage = `节点「${node.data.label || nodeId}」执行失败：${nodeError}`;
    }

    const durationMs = Date.now() - nodeStart;
    const nodeFinishedAt = new Date();
    const nodeStartedAt = new Date(nodeStart);

    // 落库节点运行
    await queryDb(
      `INSERT INTO workflow_node_runs
         (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)`,
      [
        nodeRunId,
        runId,
        nodeId,
        node.type,
        status,
        JSON.stringify(nodeInput),
        JSON.stringify(nodeOutput),
        nodeError || null,
        nodeStartedAt,
        nodeFinishedAt,
        durationMs,
      ],
    );

    nodeResults.push({
      nodeId,
      nodeType: node.type,
      status,
      input: nodeInput,
      output: nodeOutput,
      error: nodeError,
      durationMs,
    });

    if (status === 'failed') break;
  }

  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();
  const finalOutput = runStatus === 'success' ? lastOutput : null;

  // 更新运行记录
  await queryDb(
    `UPDATE workflow_runs
     SET status = $1, final_output = $2::jsonb, error_message = $3, finished_at = $4, duration_ms = $5
     WHERE id = $6`,
    [
      runStatus,
      finalOutput !== undefined && finalOutput !== null ? JSON.stringify(finalOutput) : null,
      errorMessage || null,
      finishedAt,
      durationMs,
      runId,
    ],
  );

  return {
    runId,
    status: runStatus,
    finalOutput,
    errorMessage,
    startedAt,
    finishedAt,
    durationMs,
    nodeResults,
  };
}
