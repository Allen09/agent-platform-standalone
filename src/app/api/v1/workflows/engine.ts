import { queryDb } from '@/lib/db';
import { chatCompletion, chatCompletionStream } from '@/lib/litellm';
import { safeEvalBoolean, safeEvalValue, renderTemplate } from '@/lib/safe-expr';
import { emitWorkflowEvent } from './workflow-events';

// ========== Schema 保障 ==========

let schemaEnsured = false;

export async function ensureSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS iteration INTEGER`,
    );
    await queryDb(`
      CREATE TABLE IF NOT EXISTS workflow_checkpoints (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL,
        iteration INTEGER,
        state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_workflow_checkpoints_run_created ON workflow_checkpoints(run_id, created_at)`,
    );
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS waiting_node_id TEXT`,
    );
    // === Phase 2: 版本管理 ===
    await queryDb(
      `ALTER TABLE workflows ADD COLUMN IF NOT EXISTS current_version INTEGER`,
    );
    await queryDb(`
      CREATE TABLE IF NOT EXISTS workflow_versions (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        label TEXT,
        change_summary TEXT,
        graph_json JSONB NOT NULL DEFAULT '{}'::jsonb,
        is_draft BOOLEAN NOT NULL DEFAULT false,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await queryDb(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_versions_wf_ver
       ON workflow_versions(workflow_id, version) WHERE NOT is_draft`,
    );
    await queryDb(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_versions_wf_draft
       ON workflow_versions(workflow_id) WHERE is_draft = true`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_workflow_versions_wf_created
       ON workflow_versions(workflow_id, created_at DESC)`,
    );
    // === workflow_runs → workflows 外键（级联删除）===
    await queryDb(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'workflow_runs_workflow_id_fkey'
            AND conrelid = 'workflow_runs'::regclass
        ) THEN
          ALTER TABLE workflow_runs
            ADD CONSTRAINT workflow_runs_workflow_id_fkey
            FOREIGN KEY (workflow_id)
            REFERENCES workflows(id) ON DELETE CASCADE;
        END IF;
      END $$;
    `);
    schemaEnsured = true;
  } catch (e) {
    // 忽略 schema 相关错误（如多并发调用）
    console.warn('[workflow engine] ensureSchema warning:', e instanceof Error ? e.message : String(e));
  }
}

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
    // condition
    condition_type?: 'if_else' | 'switch';
    condition_expression?: string;
    condition_variable?: string;
    switch_key?: string;
    cases?: Array<{ id: string; value: string; label?: string }>;
    switch_cases?: Array<{ id: string; value: string; label?: string }>;
    // loop
    loop_type?: 'count' | 'condition';
    loop_count?: number;
    loop_condition?: string;
    max_iterations?: number;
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
  status: 'success' | 'failed' | 'waiting_human' | 'running';
  input: unknown;
  output: unknown;
  error?: string | null;
  durationMs: number;
  iteration?: number;
}

export interface RunResult {
  runId: string;
  status: 'success' | 'failed' | 'waiting_human';
  finalOutput: unknown;
  errorMessage?: string;
  startedAt: Date;
  finishedAt?: Date;
  durationMs: number;
  nodeResults: NodeRunResult[];
  waitingNodeId?: string;
}

// ========== 工具函数 ==========

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// 对条件表达式做模板变量预处理：
// 1. 把 {{var.path}} 替换成对应值
// 2. 字符串值自动加单引号（转义内部单引号）
// 3. 数字/布尔值直接字面量
// 4. 纯裸变量名（如 "x"）也做一次变量解析尝试（兼容老写法）
function prepConditionExpr(expr: string, context: Record<string, unknown>): string {
  if (!expr) return '';
  // 替换所有 {{path}} 占位符
  let result = expr.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path: string) => {
    const val = resolveVarPath(path, context);
    return literalize(val);
  });
  // 如果表达式里没有 {{ }} 但整体看起来像裸变量（只有字母数字点，无运算符），
  // 也尝试作为布尔变量取值（兼容老写法）
  if (result === expr && /^[\w.]+$/.test(result.trim())) {
    const val = resolveVarPath(result.trim(), context);
    if (typeof val === 'boolean') return val ? 'true' : 'false';
    if (typeof val === 'number') return String(val);
    if (typeof val === 'string') return `'${val.replace(/'/g, "\\'")}'`;
  }
  return result;
}

function literalize(val: unknown): string {
  if (val === null || val === undefined) return 'null';
  if (typeof val === 'number') return String(val);
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'string') {
    return `'${val.replace(/'/g, "\\'")}'`;
  }
  // 对象/数组转 JSON（复杂类型可能用不到，兜底）
  return `'${JSON.stringify(val).replace(/'/g, "\\'")}'`;
}

// 从模板表达式（如 "start.input"）求值为原始值
function resolveVarPath(path: string, context: Record<string, unknown>): unknown {
  const parts = path.trim().split('.').filter(Boolean);
  if (parts.length === 0) return undefined;
  let cur: unknown = context;
  for (const p of parts) {
    if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
      cur = (cur as Record<string, unknown>)[p];
    } else {
      return undefined;
    }
  }
  return cur;
}

// 从模板表达式（如 "{{start.input}}"）求值为原始值
// 单变量模板直接返回原值；复杂模板返回字符串
function evaluateExpr(tpl: string, context: Record<string, unknown>): unknown {
  const trimmed = tpl.trim();
  const m = trimmed.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
  if (m) {
    const path = m[1];
    const parts = path.split('.');
    let cur: unknown = context;
    for (const p of parts) {
      if (cur && typeof cur === 'object' && p in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[p];
      } else {
        return undefined;
      }
    }
    return cur;
  }
  // 多变量或混合字符串：用 renderTemplate 返回字符串
  return renderTemplate(tpl, context);
}

// ========== 图校验 ==========

export function validateGraph(graph: GraphData): string[] {
  const { nodes, edges } = graph;
  const errors: string[] = [];

  if (nodes.length === 0) {
    return ['画布为空，请添加节点'];
  }

  const nodeMap = new Map<string, GraphNode>();
  const nodeIds = new Set<string>();
  for (const n of nodes) {
    if (nodeIds.has(n.id)) {
      errors.push(`节点 ID 重复：${n.id}`);
    }
    nodeIds.add(n.id);
    nodeMap.set(n.id, n);
  }

  // 边引用检查
  for (const e of edges) {
    if (!nodeMap.has(e.source)) {
      errors.push(`边 ${e.id} 的源节点 ${e.source} 不存在`);
    }
    if (!nodeMap.has(e.target)) {
      errors.push(`边 ${e.id} 的目标节点 ${e.target} 不存在`);
    }
  }

  // Start / End 节点统计
  const startNodes = nodes.filter((n) => n.type === 'start');
  const endNodes = nodes.filter((n) => n.type === 'end');

  if (startNodes.length === 0) errors.push('缺少 Start 节点');
  if (startNodes.length > 1) errors.push(`有 ${startNodes.length} 个 Start 节点，只允许 1 个`);
  if (endNodes.length === 0) errors.push('至少需要 1 个 End 节点');

  // 统计入度/出度
  const inCount: Record<string, number> = {};
  const outCount: Record<string, number> = {};
  for (const n of nodes) {
    inCount[n.id] = 0;
    outCount[n.id] = 0;
  }
  for (const e of edges) {
    if (nodeMap.has(e.source) && nodeMap.has(e.target)) {
      outCount[e.source] = (outCount[e.source] || 0) + 1;
      inCount[e.target] = (inCount[e.target] || 0) + 1;
    }
  }

  // 分支校验：不同节点类型允许不同数量的出边/入边
  for (const node of nodes) {
    const type = node.type;
    const out = outCount[node.id] || 0;
    const inc = inCount[node.id] || 0;

    if (type === 'start') {
      if (out === 0) errors.push(`Start 节点「${node.data.label || node.id}」没有出边`);
      if (out > 1) errors.push(`Start 节点只能有 1 条出边，当前 ${out} 条`);
      if (inc > 0) errors.push('Start 节点不能有入边');
    } else if (type === 'end') {
      if (inc === 0) errors.push(`End 节点「${node.data.label || node.id}」没有入边`);
      if (out > 0) errors.push('End 节点不能有出边');
    } else if (type === 'condition') {
      const condType = node.data.condition_type || 'if_else';
      if (condType === 'if_else') {
        if (out < 2) errors.push(`if_else 条件节点「${node.data.label || node.id}」需要 2 条出边（true/false），当前 ${out} 条`);
        if (out > 2) errors.push(`if_else 条件节点最多 2 条出边，当前 ${out} 条`);
        // 检查 handle 名称
        const trueEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'true');
        const falseEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'false');
        if (!trueEdge) errors.push(`if_else 节点「${node.data.label || node.id}」缺少 true 分支连线`);
        if (!falseEdge) errors.push(`if_else 节点「${node.data.label || node.id}」缺少 false 分支连线`);
      } else if (condType === 'switch') {
        const cases = node.data.cases || node.data.switch_cases || [];
        const expectedMin = cases.length + 1; // cases + default
        if (out < expectedMin) {
          errors.push(`switch 节点「${node.data.label || node.id}」需要至少 ${expectedMin} 条出边（${cases.length} 个 case + 1 个 default），当前 ${out} 条`);
        }
        const defaultEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'default');
        if (!defaultEdge) errors.push(`switch 节点「${node.data.label || node.id}」缺少 default 分支连线`);
      }
    } else if (type === 'loop') {
      // loop 节点：
      // 入边：1 条正常入边 + 1 条 loop_back 回边（targetHandle='loop_back'）
      // 出边：1 条 body（进入循环体）+ 1 条 exit（退出后继）
      const loopBackIn = edges.filter((e) => e.target === node.id && e.targetHandle === 'loop_back');
      const normalIn = edges.filter((e) => e.target === node.id && e.targetHandle !== 'loop_back');
      const bodyOut = edges.filter((e) => e.source === node.id && e.sourceHandle === 'body');
      const exitOut = edges.filter((e) => e.source === node.id && e.sourceHandle === 'exit');

      if (normalIn.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少进入的边`);
      if (bodyOut.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少 body 出边`);
      if (bodyOut.length > 1) errors.push(`Loop 节点「${node.data.label || node.id}」body 出边只能有 1 条`);
      if (exitOut.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少 exit 出边`);
      if (exitOut.length > 1) errors.push(`Loop 节点「${node.data.label || node.id}」exit 出边只能有 1 条`);
      if (loopBackIn.length === 0) errors.push(`Loop 节点「${node.data.label || node.id}」缺少 loop_back 回边（循环体末节点应连回 loop 节点的 loop_back）`);
      if (loopBackIn.length > 1) errors.push(`Loop 节点「${node.data.label || node.id}」loop_back 回边只能有 1 条`);
    } else if (type === 'llm' || type === 'tool' || type === 'code' || type === 'llm_node' || type === 'tool_node') {
      // 普通处理节点：入度任意（支持合并），出度最多 1
      if (out > 1) errors.push(`节点「${node.data.label || node.id}」有 ${out} 条出边，普通节点最多 1 条出边`);
    }
  }

  // 支持的节点类型
  const supportedTypes = new Set(['start', 'end', 'llm', 'tool', 'condition', 'loop', 'code', 'human']);
  for (const node of nodes) {
    if (!supportedTypes.has(node.type)) {
      errors.push(`节点「${node.data.label || node.id}」类型 ${node.type} 当前版本不支持执行`);
    }
  }

  // 检查可达性（排除 loop_back 回边，用正向遍历 DAG 视角）
  if (startNodes.length === 1 && endNodes.length > 0) {
    const visited = new Set<string>();
    const stack = [startNodes[0].id];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const e of edges) {
        // 排除 loop_back 回边（不参与可达性计算）
        if (e.source === cur && nodeMap.has(e.target)) {
          // loop 节点的 loop_back 是入边方向，不会出现在 source 侧；但保险起见这里按 source 侧判断
          stack.push(e.target);
        }
      }
    }
    const reachableEnd = endNodes.filter((e) => visited.has(e.id));
    if (reachableEnd.length === 0) {
      errors.push('Start 节点无法到达任何 End 节点，请检查连线');
    }
  }

  // Loop 回边合法性校验：
  // loop_back 边的 source（循环体末节点）必须从该 loop 节点 body 出边可达
  for (const node of nodes) {
    if (node.type !== 'loop') continue;
    const bodyEdge = edges.find((e) => e.source === node.id && e.sourceHandle === 'body');
    const loopBackEdge = edges.find((e) => e.target === node.id && e.targetHandle === 'loop_back');
    if (!bodyEdge || !loopBackEdge) continue;

    // 从 body 首节点出发，沿出边走（排除 loop_back 方向回 loop 节点自身），看能否到达 loopBack.source
    const bodyStartId = bodyEdge.target;
    const loopBackSource = loopBackEdge.source;
    const visited = new Set<string>();
    const stack = [bodyStartId];
    let reachable = false;
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (cur === loopBackSource) {
        reachable = true;
        break;
      }
      for (const e of edges) {
        if (e.source === cur) {
          // 不沿 loop 节点的 loop_back 入口进去（避免绕回自己）
          // 但可以沿其他边走
          const tgt = nodeMap.get(e.target);
          if (tgt && tgt.type === 'loop' && e.targetHandle === 'loop_back') continue;
          stack.push(e.target);
        }
      }
    }
    if (!reachable) {
      errors.push(`Loop 节点「${node.data.label || node.id}」的 body 出边无法到达 loop_back 回边的起点，请检查循环体连线`);
    }
  }

  return errors;
}

// ========== 指针式执行引擎 ==========

interface ExecContext {
  graph: GraphData;
  nodeMap: Map<string, GraphNode>;
  context: Record<string, unknown>; // 执行上下文（顶层平铺 + 节点命名空间）
  lastOutput: unknown;
  runId: string;
  workflowId: string;
  nodeResults: NodeRunResult[];
  errors: string[]; // 累计致命错误
}

// 找某个节点的下一个节点（单出边场景）
function findNextNodeId(ctx: ExecContext, nodeId: string, handle?: string): string | null {
  const { graph, nodeMap } = ctx;
  const outEdges = graph.edges.filter((e) => e.source === nodeId);
  let next: GraphEdge | undefined;
  if (handle !== undefined) {
    next = outEdges.find((e) => e.sourceHandle === handle);
  } else {
    next = outEdges[0];
  }
  if (!next) return null;
  return nodeMap.has(next.target) ? next.target : null;
}

// 执行单个节点并落库
async function runAndRecord(
  ctx: ExecContext,
  node: GraphNode,
  nodeInput: unknown,
  executor: () => Promise<{ output: unknown; extra?: Record<string, unknown> }>,
  iteration?: number,
): Promise<{ status: 'success' | 'failed'; output: unknown; error?: string }> {
  const nodeStart = Date.now();
  const nodeRunId = genId('nrun');
  let nodeOutput: unknown = null;
  let nodeError: string | undefined;
  let status: 'success' | 'failed' = 'success';

  // 发射 node_started 事件
  emitWorkflowEvent({
    type: 'node_started',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: node.type,
    iteration: iteration ?? null,
  });

  try {
    const r = await executor();
    nodeOutput = r.output;
  } catch (err) {
    status = 'failed';
    nodeError = err instanceof Error ? err.message : String(err);
  }

  const durationMs = Date.now() - nodeStart;
  const nodeFinishedAt = new Date();
  const nodeStartedAt = new Date(nodeStart);

  // 落库
  await queryDb(
    `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms, iteration)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12)`,
    [
      nodeRunId,
      ctx.runId,
      node.id,
      node.type,
      status,
      JSON.stringify(nodeInput),
      JSON.stringify(nodeOutput),
      nodeError || null,
      nodeStartedAt,
      nodeFinishedAt,
      durationMs,
      iteration ?? null,
    ],
  );

  const result: NodeRunResult = {
    nodeId: node.id,
    nodeType: node.type,
    status,
    input: nodeInput,
    output: nodeOutput,
    error: nodeError,
    durationMs,
    iteration,
  };
  ctx.nodeResults.push(result);

  // 发射 node_completed / node_failed 事件
  if (status === 'success') {
    emitWorkflowEvent({
      type: 'node_completed',
      run_id: ctx.runId,
      node_id: node.id,
      node_type: node.type,
      iteration: iteration ?? null,
      output: nodeOutput,
      duration_ms: durationMs,
    });
    // 节点成功后写检查点（异步 fire-and-forget，不阻塞主流程）
    void writeCheckpoint(ctx, node.id, iteration);
  } else {
    emitWorkflowEvent({
      type: 'node_failed',
      run_id: ctx.runId,
      node_id: node.id,
      node_type: node.type,
      iteration: iteration ?? null,
      error: nodeError || '',
      duration_ms: durationMs,
    });
  }

  return { status, output: nodeOutput, error: nodeError };
}

// 写检查点（失败不抛出，只记日志）
async function writeCheckpoint(
  ctx: ExecContext,
  nodeId: string,
  iteration?: number,
): Promise<void> {
  try {
    const checkpointId = `ckpt_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    // 深拷贝 context（防止后续修改影响快照）
    const snapshot = JSON.parse(JSON.stringify(ctx.context));
    await queryDb(
      `INSERT INTO workflow_checkpoints (id, run_id, node_id, iteration, state_json)
       VALUES ($1, $2, $3, $4, $5)`,
      [checkpointId, ctx.runId, nodeId, iteration ?? null, snapshot],
    );
  } catch (e) {
    console.warn(
      `[checkpoint] write failed for run=${ctx.runId} node=${nodeId}:`,
      e instanceof Error ? e.message : String(e),
    );
  }
}

// ====== 各类型节点执行 ======

async function executeStartNode(
  ctx: ExecContext,
  node: GraphNode,
  triggerInput: Record<string, unknown>,
): Promise<'continue' | 'stop'> {
  const nodeInput = triggerInput;
  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const vars = node.data.input_vars || [];
    const output: Record<string, unknown> = {};
    for (const v of vars) {
      const name = v.name;
      if (triggerInput[name] !== undefined && triggerInput[name] !== '') {
        output[name] = triggerInput[name];
      } else if (v.default_value !== undefined && v.default_value !== '') {
        output[name] = v.default_value;
      } else if (v.required) {
        throw new Error(`必填参数「${name}」未提供`);
      } else {
        output[name] = '';
      }
    }
    return { output };
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }

  const output = r.output as Record<string, unknown>;
  // 1) 平铺到 context 顶层
  for (const [k, v] of Object.entries(output)) {
    if (!(k in ctx.context)) {
      ctx.context[k] = v;
    }
  }
  // 2) 节点命名空间
  ctx.context[node.id] = output;
  ctx.lastOutput = output.output ?? output;
  return 'continue';
}

// LLM 流式调用辅助：流式读取网关 SSE，逐 token 发 llm_chunk 事件，返回完整文本
async function streamLlmCall(
  ctx: ExecContext,
  nodeId: string,
  model: string,
  messages: Array<{ role: string; content: string }>,
  options: { temperature?: number; max_tokens?: number } = {},
): Promise<string> {
  const result = await chatCompletionStream(model, messages as never, options as never);
  if (!result.success || !result.stream) {
    // 流式失败，回退到非流式
    const fallback = await chatCompletion(model, messages as never, options as never);
    if (!fallback.success || !fallback.data) {
      throw new Error(fallback.error?.message || 'LLM 调用失败');
    }
    const content = fallback.data.content || '';
    // 回退情况下也发一个 chunk 表示完整内容
    emitWorkflowEvent({
      type: 'llm_chunk',
      run_id: ctx.runId,
      node_id: nodeId,
      content,
    });
    return content;
  }

  const reader = result.stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let fullContent = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // 按行解析 SSE
      const lines = buffer.split('\n');
      buffer = lines.pop() || ''; // 最后一行可能不完整，留到下次

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (!trimmed.startsWith('data:')) continue;
        const dataStr = trimmed.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') continue;

        try {
          const data = JSON.parse(dataStr);
          const delta = data?.choices?.[0]?.delta?.content;
          if (delta && typeof delta === 'string') {
            fullContent += delta;
            emitWorkflowEvent({
              type: 'llm_chunk',
              run_id: ctx.runId,
              node_id: nodeId,
              content: delta,
            });
          }
        } catch {
          // 忽略解析失败的行
        }
      }
    }
    return fullContent;
  } finally {
    reader.releaseLock();
  }
}

async function executeLlmNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'continue' | 'stop'> {
  const promptTpl = node.data.prompt || '';
  const renderedPrompt = renderTemplate(promptTpl, ctx.context);
  const nodeInput = {
    prompt_template: promptTpl,
    prompt: renderedPrompt,
    temperature: node.data.temperature,
    model_alias: node.data.model_alias,
  };

  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const temperature = typeof node.data.temperature === 'number' ? node.data.temperature : 0.7;
    const modelAlias = node.data.model_alias || 'default-model';
    let model = 'deepseek-chat';
    if (modelAlias && modelAlias !== 'default-model') {
      model = modelAlias;
    }

    const content = await streamLlmCall(ctx, node.id, model, [
      { role: 'user', content: renderedPrompt },
    ], { temperature, max_tokens: 1024 });

    return { output: { output: content } };
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  ctx.context[node.id] = r.output;
  ctx.lastOutput = (r.output as Record<string, unknown>)?.output ?? r.output;
  return 'continue';
}

// ====== Human 人工审批节点 ======

async function executeHumanNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'wait' | 'stop'> {
  const approvalPrompt = (node.data.approval_prompt as string) || '请审批';
  const approvalMode = (node.data.approval_mode as string) || 'approve_reject';
  const onReject = (node.data.on_reject as string) || 'abort';
  const modifySchema = (node.data.modify_schema as string[]) || [];
  const timeoutSeconds = Number(node.data.timeout_seconds) || 0;
  const timeoutAction = (node.data.timeout_action as string) || 'reject';

  // 变量替换
  const renderedPrompt = renderTemplate(approvalPrompt, ctx.context);

  // 插入 waiting_human 状态的 node_run 记录
  const nodeRunId = `nr_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  const nodeStartedAt = new Date();
  try {
    await queryDb(
      `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, NULL, NULL)`,
      [
        nodeRunId,
        ctx.runId,
        node.id,
        'human',
        'waiting_human',
        JSON.stringify({ approval_prompt: renderedPrompt, approval_mode: approvalMode, modify_schema: modifySchema }),
        null,
        null,
        nodeStartedAt,
      ],
    );
  } catch (e) {
    console.warn('[human] insert node_run failed:', e instanceof Error ? e.message : String(e));
  }

  // 更新 run 状态为 waiting_human
  try {
    await queryDb(
      `UPDATE workflow_runs SET status = 'waiting_human', waiting_node_id = $2 WHERE id = $1`,
      [ctx.runId, node.id],
    );
  } catch (e) {
    console.warn('[human] update run status failed:', e instanceof Error ? e.message : String(e));
  }

  // 当前关键变量（顶层平铺变量）
  const currentVariables: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ctx.context)) {
    if (!k.includes('.') && typeof v !== 'object' && v !== null) {
      currentVariables[k] = v;
    }
  }

  // 写检查点（同步写，确保挂起前持久化）
  await writeCheckpoint(ctx, node.id);

  // 发射 human_waiting 事件
  emitWorkflowEvent({
    type: 'human_waiting',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: 'human',
    approval_prompt: renderedPrompt,
    approval_mode: approvalMode,
    modify_schema: modifySchema,
    current_variables: currentVariables,
    on_reject: onReject,
  });

  // 超时定时器（非阻塞，进程重启后不恢复定时器，但状态保持 waiting_human）
  if (timeoutSeconds > 0) {
    const runId = ctx.runId;
    const nodeData = node.data;
    setTimeout(() => {
      autoTimeoutHuman(runId, node.id, timeoutAction, nodeData).catch((e) =>
        console.warn('[human] timeout error:', e instanceof Error ? e.message : String(e)),
      );
    }, timeoutSeconds * 1000);
  }

  return 'wait';
}

// 超时自动处理（进程内有效，重启后丢失定时器但状态不丢）
async function autoTimeoutHuman(
  runId: string,
  nodeId: string,
  timeoutAction: string,
  nodeData: GraphNode['data'],
): Promise<void> {
  const res = await queryDb(
    `SELECT status FROM workflow_runs WHERE id = $1`,
    [runId],
  );
  const statusRows = res.rows as Array<{ status: string }>;
  if (statusRows.length === 0 || statusRows[0].status !== 'waiting_human') return;

  // 状态还是 waiting_human，触发超时处理
  const decision = timeoutAction === 'approve' ? 'approved' : 'rejected';
  const result = await resumeFromHuman(runId, nodeId, {
    decision,
    comment: `超时自动${decision === 'approved' ? '通过' : '拒绝'}`,
    modifications: {},
    nodeData,
  });
  void result;
}

async function executeToolNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'continue' | 'stop'> {
  const nodeInput = { tool_id: node.data.tool_id, param_mapping: node.data.param_mapping };
  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const toolId = node.data.tool_id;
    if (!toolId) throw new Error('Tool 节点未配置工具');

    const paramMapping = node.data.param_mapping || {};
    const inputArgs: Record<string, unknown> = {};
    for (const [key, tpl] of Object.entries(paramMapping)) {
      if (typeof tpl === 'string') {
        inputArgs[key] = evaluateExpr(tpl, ctx.context);
      } else {
        inputArgs[key] = tpl;
      }
    }

    const toolRes = await queryDb('SELECT * FROM mcp_tools WHERE id = $1', [toolId]);
    if (toolRes.rows.length === 0) throw new Error(`工具不存在：${toolId}`);
    const tool = toolRes.rows[0] as Record<string, unknown>;
    if (tool.status !== 'enabled') throw new Error('工具已禁用');

    const sourceService = tool.source_service as string;
    const connRes = await queryDb(
      'SELECT id, status FROM mcp_connections WHERE name = $1 LIMIT 1',
      [sourceService],
    );
    if (connRes.rows.length === 0) throw new Error(`未找到所属 MCP 连接「${sourceService}」`);
    const conn = connRes.rows[0] as Record<string, unknown>;
    if (conn.status !== 'connected') throw new Error(`所属 MCP 连接「${sourceService}」当前状态为 ${conn.status}，未就绪`);

    throw new Error('MCP 工具客户端调用尚未接入');
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  ctx.context[node.id] = r.output;
  ctx.lastOutput = r.output;
  return 'continue';
}

async function executeEndNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'continue' | 'stop'> {
  const nodeInput = { output_expr: node.data.output_expr };
  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const expr = node.data.output_expr;
    if (!expr) return { output: ctx.lastOutput };
    return { output: evaluateExpr(expr, ctx.context) };
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  ctx.context[node.id] = r.output;
  ctx.lastOutput = (r.output as Record<string, unknown>)?.output ?? r.output;
  return 'stop'; // end 节点终止
}

async function executeCodeNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'continue' | 'stop'> {
  const nodeInput = { code: node.data.code, code_language: node.data.code_language };
  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    // 桩实现：code 节点暂不执行真实代码，返回空对象 + 变量赋值
    // 支持 data.output_var / output_value 简单模拟
    const outputVar = (node.data.output_var as string) || 'result';
    const outputVal = node.data.output_value !== undefined ? node.data.output_value : null;
    // 若填了 output_expr 就用表达式算
    let value: unknown = outputVal;
    if (typeof node.data.output_expr === 'string' && node.data.output_expr) {
      value = evaluateExpr(node.data.output_expr, ctx.context);
    }
    return { output: { [outputVar]: value, output: value } };
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  ctx.context[node.id] = r.output;
  ctx.lastOutput = (r.output as Record<string, unknown>)?.output ?? r.output;
  return 'continue';
}

// ====== Condition 节点 ======

async function executeConditionNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<{ status: 'success' | 'failed'; takenBranch: string }> {
  const condType = node.data.condition_type || 'if_else';

  const nodeInput = {
    condition_type: condType,
    condition_expression: node.data.condition_expression,
    switch_key: node.data.switch_key,
    cases: node.data.cases,
  };

  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    if (condType === 'if_else') {
      const expr = node.data.condition_expression || '';
      const prepped = prepConditionExpr(expr, ctx.context);
      const result = safeEvalBoolean(prepped, ctx.context);
      const takenBranch = result ? 'true' : 'false';
      return {
        output: {
          result,
          taken_branch: takenBranch,
          expression: expr,
        },
      };
    } else {
      // switch 模式
      const switchKey = node.data.condition_variable || node.data.switch_key || '';
      const cases = node.data.cases || node.data.switch_cases || [];
      // 直接从 context 按变量路径读取值
      const keyValue = resolveVarPath(switchKey, ctx.context);
      let takenBranch = 'default';
      let matchedValue: string | undefined;
      for (const c of cases as Array<{ id: string; value: string; label?: string }>) {
        // case.value 是字符串字面量，比较时尝试按字符串相等
        if (String(keyValue) === String(c.value)) {
          // taken_branch 优先用 label（与前端 handle sourceHandle 对齐），fallback 到 id
          takenBranch = c.label || c.id;
          matchedValue = c.value;
          break;
        }
      }
      return {
        output: {
          switch_key: switchKey,
          switch_value: keyValue,
          matched_case: takenBranch,
          matched_value: matchedValue,
          taken_branch: takenBranch,
        },
      };
    }
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return { status: 'failed', takenBranch: '' };
  }
  const out = r.output as Record<string, unknown>;
  ctx.context[node.id] = out;
  ctx.lastOutput = out;
  return { status: 'success', takenBranch: String(out.taken_branch) };
}

// ====== Loop 节点 ======

// 提取循环体节点列表（从 body 首节点出发，到 loop_back 源节点结束）
function getLoopBodyNodeIds(ctx: ExecContext, loopNodeId: string): string[] {
  const { graph, nodeMap } = ctx;
  const bodyEdge = graph.edges.find((e) => e.source === loopNodeId && e.sourceHandle === 'body');
  const loopBackEdge = graph.edges.find((e) => e.target === loopNodeId && e.targetHandle === 'loop_back');
  if (!bodyEdge || !loopBackEdge) return [];

  const startId = bodyEdge.target;
  const endId = loopBackEdge.source;
  if (startId === endId) return [startId];

  // BFS 找路径（假设循环体是线性或简单结构，按拓扑排序收集所有可达节点）
  const bodyNodes: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [startId];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    bodyNodes.push(cur);
    if (cur === endId) break;

    const outEdges = graph.edges.filter((e) => e.source === cur);
    for (const e of outEdges) {
      if (!nodeMap.has(e.target)) continue;
      // 不把 loop 节点本身算进去
      if (e.target === loopNodeId) continue;
      if (!visited.has(e.target)) {
        queue.push(e.target);
      }
    }
  }

  // 若 endId 不在列表中，至少把它加上
  if (!bodyNodes.includes(endId)) bodyNodes.push(endId);

  return bodyNodes;
}

async function executeLoopNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'continue' | 'stop'> {
  const loopType = node.data.loop_type || 'count';
  const loopCount = Math.max(0, Math.floor(Number(node.data.loop_count) || 0));
  const loopCondition = node.data.loop_condition || '';
  const maxIter = Math.min(500, Math.max(1, Math.floor(Number(node.data.max_iterations) || 50)));

  const bodyNodeIds = getLoopBodyNodeIds(ctx, node.id);
  const { nodeMap } = ctx;

  const nodeInput = {
    loop_type: loopType,
    loop_count: loopCount,
    loop_condition: loopCondition,
    max_iterations: maxIter,
    body_nodes: bodyNodeIds,
  };

  // 记录 loop 节点自身（在循环开始先写一条记录表示 loop 节点开始，后续再补最终结果）
  // 简化处理：循环结束后整体落一条 loop 节点结果
  const loopStart = Date.now();
  let iteration = 0;
  let exitedBy: 'count' | 'condition' | 'max_iterations' | 'error' = 'count';
  let loopError: string | undefined;
  let loopStatus: 'success' | 'failed' = 'success';

  // 循环前创建一个独立作用域（用局部变量累积 iteration 信息）
  // 循环体内节点的执行上下文复用 ctx.context（变量共享）
  // 每次迭代：按 bodyNodeIds 顺序执行每个节点（iteration 标记）

  // 初始化循环变量（第 0 次，用于 condition 首次判断）
  ctx.context['loop'] = {
    index: 0,
    iteration: 0,
    iteration0: -1,
  };

  const shouldContinue = (i: number): boolean => {
    if (loopType === 'count') {
      return i < loopCount;
    } else {
      // condition：先判断条件（当前 loop.iteration 已设置为 i 值）
      try {
        const prepped = prepConditionExpr(loopCondition, ctx.context);
        return safeEvalBoolean(prepped, ctx.context);
      } catch {
        return false;
      }
    }
  };

  while (iteration < maxIter) {
    // 先判断是否继续
    // count 模式: iteration < loopCount
    // condition 模式: 求值 loop_condition（基于当前 loop.iteration）
    if (!shouldContinue(iteration)) {
      if (loopType === 'count') {
        exitedBy = 'count';
      } else {
        exitedBy = 'condition';
      }
      break;
    }

    iteration++;

    // 更新循环变量到上下文
    ctx.context['loop'] = {
      index: iteration,         // 第几次迭代，从 1 开始
      iteration: iteration,
      iteration0: iteration - 1, // 从 0 开始
    };

    // 执行循环体
    let bodyFailed = false;
    for (const bodyNodeId of bodyNodeIds) {
      const bodyNode = nodeMap.get(bodyNodeId);
      if (!bodyNode) continue;

      // 循环体内只执行普通节点（llm/tool/code 等）
      // 若遇到 start/end/condition/loop 等复杂节点，直接按普通节点处理
      let result: 'continue' | 'stop' = 'continue';

      if (bodyNode.type === 'llm') {
        result = await executeLlmNodeInLoop(ctx, bodyNode, iteration);
      } else if (bodyNode.type === 'tool') {
        result = await executeToolNodeInLoop(ctx, bodyNode, iteration);
      } else if (bodyNode.type === 'code') {
        result = await executeCodeNodeInLoop(ctx, bodyNode, iteration);
      } else if (bodyNode.type === 'condition') {
        // 循环体内部嵌套条件：先执行 condition 节点（带 iteration）
        const condRes = await executeConditionNodeInLoop(ctx, bodyNode, iteration);
        if (condRes.status === 'failed') {
          result = 'stop';
        } else {
          // 条件分支处理：找到 taken_branch 对应的下一个节点
          const nextId = findNextNodeId(ctx, bodyNode.id, condRes.takenBranch);
          // 由于 bodyNodeIds 是预定义的列表，这里简化处理：
          // 如果 nextId 在 bodyNodeIds 后面，就跳过中间节点；但为了简单，
          // 我们仍然按 bodyNodeIds 顺序执行，仅在遇到分支时跳过不匹配的分支节点
          // 更简单的做法：把整个 body 当作线性，condition 节点的两个分支在 body 之外
          // 考虑到复杂度，这里简单让 condition 节点的输出写入 context，后续节点继续执行
          // （实际复杂分支需要用子图，MVP 阶段简单处理）
          result = 'continue';
        }
      } else {
        // 未知节点类型，跳过
        continue;
      }

      if (result === 'stop') {
        bodyFailed = true;
        break;
      }
    }

    if (bodyFailed) {
      loopStatus = 'failed';
      loopError = `循环体第 ${iteration} 次迭代执行失败`;
      exitedBy = 'error';
      break;
    }
  }

  // 检查是否因 max_iterations 达到上限退出（while 条件拦截）
  if (iteration >= maxIter && loopStatus === 'success' && exitedBy === 'count') {
    // count 模式下 loopCount >= maxIter 时触发上限
    loopStatus = 'failed';
    loopError = `超过最大迭代次数 ${maxIter}，已强制终止`;
    exitedBy = 'max_iterations';
  }

  const durationMs = Date.now() - loopStart;
  const finalOutput = {
    loop_type: loopType,
    iterations: iteration,
    exited_by: exitedBy,
    max_iterations: maxIter,
    loop_count: loopCount,
    loop_condition: loopCondition,
  };

  // 落库 loop 节点自身
  const nodeRunId = genId('nrun');
  const startedAt = new Date(loopStart);
  const finishedAt = new Date();
  await queryDb(
    `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)`,
    [
      nodeRunId,
      ctx.runId,
      node.id,
      node.type,
      loopStatus,
      JSON.stringify(nodeInput),
      JSON.stringify(finalOutput),
      loopError || null,
      startedAt,
      finishedAt,
      durationMs,
    ],
  );

  ctx.nodeResults.push({
    nodeId: node.id,
    nodeType: node.type,
    status: loopStatus,
    input: nodeInput,
    output: finalOutput,
    error: loopError,
    durationMs,
  });

  ctx.context[node.id] = finalOutput;
  ctx.lastOutput = finalOutput;

  if (loopStatus === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${loopError}`);
    return 'stop';
  }
  return 'continue';
}

// 循环体内执行节点的辅助函数（带 iteration 参数）
async function executeLlmNodeInLoop(
  ctx: ExecContext,
  node: GraphNode,
  iteration: number,
): Promise<'continue' | 'stop'> {
  const promptTpl = node.data.prompt || '';
  const renderedPrompt = renderTemplate(promptTpl, ctx.context);
  const nodeInput = {
    prompt_template: promptTpl,
    prompt: renderedPrompt,
    temperature: node.data.temperature,
    model_alias: node.data.model_alias,
  };

  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const temperature = typeof node.data.temperature === 'number' ? node.data.temperature : 0.7;
    const modelAlias = node.data.model_alias || 'default-model';
    let model = 'deepseek-chat';
    if (modelAlias && modelAlias !== 'default-model') model = modelAlias;

    // 流式调用 LLM，逐 token 发射事件
    const result = await chatCompletionStream(model, [{ role: 'user', content: renderedPrompt }] as never, { temperature, max_tokens: 1024 } as never);
    let fullContent = '';
    let finishReason = '';
    let promptTokens = 0, completionTokens = 0, totalTokens = 0;

    if (!result.success || !result.stream) {
      // 流式失败回退到非流式
      const fallback = await chatCompletion(model, [{ role: 'user', content: renderedPrompt }] as never, { temperature, max_tokens: 1024 } as never);
      if (!fallback.success || !fallback.data) {
        throw new Error(fallback.error?.message || 'LLM 调用失败');
      }
      fullContent = fallback.data.content || '';
      emitWorkflowEvent({
        type: 'llm_chunk',
        run_id: ctx.runId,
        node_id: node.id,
        iteration: iteration,
        content: fullContent,
      });
    } else {
      const reader = result.stream.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data:')) continue;
            const dataStr = trimmed.slice(5).trim();
            if (!dataStr || dataStr === '[DONE]') continue;
            try {
              const data = JSON.parse(dataStr);
              const delta = data?.choices?.[0]?.delta?.content;
              if (delta && typeof delta === 'string') {
                fullContent += delta;
                emitWorkflowEvent({
                  type: 'llm_chunk',
                  run_id: ctx.runId,
                  node_id: node.id,
                  iteration: iteration,
                  content: delta,
                });
              }
              if (data?.usage) {
                promptTokens = data.usage.prompt_tokens ?? 0;
                completionTokens = data.usage.completion_tokens ?? 0;
                totalTokens = data.usage.total_tokens ?? 0;
              }
              if (data?.choices?.[0]?.finish_reason) {
                finishReason = data.choices[0].finish_reason;
              }
            } catch {
              // ignore
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    }

    return {
      output: { output: fullContent },
      output_content: fullContent,
      finish_reason: finishReason,
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens },
    };
  }, iteration);

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」第 ${iteration} 次迭代失败：${r.error}`);
    return 'stop';
  }
  ctx.context[node.id] = r.output;
  ctx.lastOutput = (r.output as Record<string, unknown>)?.output ?? r.output;
  return 'continue';
}

async function executeToolNodeInLoop(
  ctx: ExecContext,
  node: GraphNode,
  iteration: number,
): Promise<'continue' | 'stop'> {
  const nodeInput = { tool_id: node.data.tool_id, param_mapping: node.data.param_mapping };
  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const toolId = node.data.tool_id;
    if (!toolId) throw new Error('Tool 节点未配置工具');
    const paramMapping = node.data.param_mapping || {};
    const inputArgs: Record<string, unknown> = {};
    for (const [key, tpl] of Object.entries(paramMapping)) {
      if (typeof tpl === 'string') inputArgs[key] = evaluateExpr(tpl, ctx.context);
      else inputArgs[key] = tpl;
    }
    // 简化：直接抛出（MCP 工具尚未接入）
    throw new Error('MCP 工具客户端调用尚未接入');
  }, iteration);

  if (r.status === 'failed') return 'stop';
  ctx.context[node.id] = r.output;
  ctx.lastOutput = r.output;
  return 'continue';
}

async function executeCodeNodeInLoop(
  ctx: ExecContext,
  node: GraphNode,
  iteration: number,
): Promise<'continue' | 'stop'> {
  const nodeInput = { code: node.data.code, code_language: node.data.code_language };
  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const outputVar = (node.data.output_var as string) || 'result';
    let value: unknown = null;
    if (typeof node.data.output_expr === 'string' && node.data.output_expr) {
      value = evaluateExpr(node.data.output_expr, ctx.context);
    }
    return { output: { [outputVar]: value, output: value } };
  }, iteration);

  if (r.status === 'failed') return 'stop';
  ctx.context[node.id] = r.output;
  ctx.lastOutput = (r.output as Record<string, unknown>)?.output ?? r.output;
  return 'continue';
}

async function executeConditionNodeInLoop(
  ctx: ExecContext,
  node: GraphNode,
  iteration: number,
): Promise<{ status: 'success' | 'failed'; takenBranch: string }> {  const condType = node.data.condition_type || 'if_else';
  const nodeInput = {
    condition_type: condType,
    condition_expression: node.data.condition_expression,
    switch_key: node.data.switch_key,
    cases: node.data.cases,
  };

  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    if (condType === 'if_else') {
      const expr = node.data.condition_expression || '';
      const prepped = prepConditionExpr(expr, ctx.context);
      const result = safeEvalBoolean(prepped, ctx.context);
      const takenBranch = result ? 'true' : 'false';
      return { output: { result, taken_branch: takenBranch, expression: expr } };
    } else {
      const switchKey = node.data.condition_variable || node.data.switch_key || '';
      const cases = node.data.cases || node.data.switch_cases || [];
      const keyValue = resolveVarPath(switchKey, ctx.context);
      let takenBranch = 'default';
      for (const c of cases as Array<{ id: string; value: string; label?: string }>) {
        if (String(keyValue) === String(c.value)) {
          takenBranch = c.label || c.id;
          break;
        }
      }
      return { output: { switch_key: switchKey, switch_value: keyValue, taken_branch: takenBranch } };
    }
  }, iteration);

  if (r.status === 'failed') return { status: 'failed', takenBranch: '' };
  const out = r.output as Record<string, unknown>;
  ctx.context[node.id] = out;
  return { status: 'success', takenBranch: String(out.taken_branch) };
}

// ========== 主执行函数（指针式推进） ==========

export interface StartRunResult {
  runId: string;
  status: 'running' | 'failed';
  errorMessage?: string;
  startedAt: Date;
}

/**
 * 启动工作流（异步模式）：
 * - 先做图校验和初始化
 * - 创建 running 状态的 run 记录
 * - 后台异步执行（通过事件总线推送进度）
 * - 立即返回 runId
 */
export async function startWorkflowRun(
  workflowId: string,
  graph: GraphData,
  triggerInput: Record<string, unknown> = {},
): Promise<StartRunResult> {
  await ensureSchema();
  const runId = genId('run');
  const startedAt = new Date();

  // 初始校验
  const errors = validateGraph(graph);
  if (errors.length > 0) {
    const finishedAt = new Date();
    const errorMessage = errors.join('；');
    await queryDb(
      `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, error_message, started_at, finished_at, duration_ms)
       VALUES ($1, $2, 'failed', $3::jsonb, $4, $5, $6, $7)`,
      [runId, workflowId, JSON.stringify(triggerInput), errorMessage, startedAt, finishedAt, 0],
    );
    emitWorkflowEvent({
      type: 'run_failed',
      run_id: runId,
      workflow_id: workflowId,
      status: 'failed',
      error_message: errorMessage,
      duration_ms: 0,
    });
    return { runId, status: 'failed', errorMessage, startedAt };
  }

  // 插入运行记录（running）
  await queryDb(
    `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, started_at)
     VALUES ($1, $2, 'running', $3::jsonb, $4)`,
    [runId, workflowId, JSON.stringify(triggerInput), startedAt],
  );

  // 发射 run_started 事件
  emitWorkflowEvent({
    type: 'run_started',
    run_id: runId,
    workflow_id: workflowId,
    trigger_input: triggerInput,
  });

  // 后台异步执行（fire-and-forget）
  setImmediate(() => {
    executeWorkflowMain(runId, workflowId, graph, triggerInput, startedAt).catch((err) => {
      console.error('[workflow engine] background execute error:', err);
    });
  });

  return { runId, status: 'running', startedAt };
}

/**
 * 同步执行工作流（等待完成后返回完整结果）
 * 兼容旧调用方式，内部通过 executeWorkflowMain 执行
 */
export async function executeWorkflow(
  workflowId: string,
  graph: GraphData,
  triggerInput: Record<string, unknown> = {},
): Promise<RunResult> {
  await ensureSchema();
  const runId = genId('run');
  const startedAt = new Date();

  // 初始校验
  const errors = validateGraph(graph);
  if (errors.length > 0) {
    const finishedAt = new Date();
    const errorMessage = errors.join('；');
    await queryDb(
      `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, error_message, started_at, finished_at, duration_ms)
       VALUES ($1, $2, 'failed', $3::jsonb, $4, $5, $6, $7)`,
      [runId, workflowId, JSON.stringify(triggerInput), errorMessage, startedAt, finishedAt, 0],
    );
    emitWorkflowEvent({
      type: 'run_failed',
      run_id: runId,
      workflow_id: workflowId,
      status: 'failed',
      error_message: errorMessage,
      duration_ms: 0,
    });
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

  emitWorkflowEvent({
    type: 'run_started',
    run_id: runId,
    workflow_id: workflowId,
    trigger_input: triggerInput,
  });

  return executeWorkflowMain(runId, workflowId, graph, triggerInput, startedAt);
}

// 真正的主执行逻辑（供 startWorkflowRun 和 executeWorkflow 共用）
async function executeWorkflowMain(
  runId: string,
  workflowId: string,
  graph: GraphData,
  triggerInput: Record<string, unknown>,
  startedAt: Date,
): Promise<RunResult> {
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const ctx: ExecContext = {
    graph,
    nodeMap,
    context: {},
    lastOutput: null,
    runId,
    workflowId,
    nodeResults: [],
    errors: [],
  };

  // 从 start 节点开始
  const startNode = graph.nodes.find((n) => n.type === 'start');
  if (!startNode) {
    // 不应该走到这里（validateGraph 已保证）
    const finishedAt = new Date();
    await queryDb(
      `UPDATE workflow_runs SET status = 'failed', error_message = '未找到 Start 节点', finished_at = $1, duration_ms = 0 WHERE id = $2`,
      [finishedAt, runId],
    );
    return {
      runId,
      status: 'failed',
      finalOutput: null,
      errorMessage: '未找到 Start 节点',
      startedAt,
      finishedAt,
      durationMs: 0,
      nodeResults: [],
    };
  }

  // 执行 Start 节点
  const startResult = await executeStartNode(ctx, startNode, triggerInput);
  if (startResult === 'stop') {
    return finishWorkflow(ctx, startedAt);
  }

  // 指针式推进：从 Start 的出边开始，逐个执行
  let currentId: string | null = findNextNodeId(ctx, startNode.id);
  const visitedNodes = new Set<string>([startNode.id]);
  const MAX_STEPS = 1000; // 总步数上限，兜底防止死循环
  let steps = 0;

  while (currentId && steps < MAX_STEPS) {
    steps++;
    const node = nodeMap.get(currentId);
    if (!node) break;

    // 防止同一节点被重复访问（非 Loop/Condition 场景）
    // 但 Loop 内部节点会被重复访问，所以只对非循环体节点做重复检查
    // 简化：这里不做全局 visited 限制，靠 Loop 节点自己控制迭代次数

    if (node.type === 'llm') {
      const r = await executeLlmNode(ctx, node);
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else if (node.type === 'tool') {
      const r = await executeToolNode(ctx, node);
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else if (node.type === 'code') {
      const r = await executeCodeNode(ctx, node);
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else if (node.type === 'condition') {
      const condRes = await executeConditionNode(ctx, node);
      if (condRes.status === 'failed') break;
      currentId = findNextNodeId(ctx, node.id, condRes.takenBranch);
    } else if (node.type === 'loop') {
      const r = await executeLoopNode(ctx, node);
      if (r === 'stop') break;
      // loop 结束后走 exit 出边
      currentId = findNextNodeId(ctx, node.id, 'exit');
    } else if (node.type === 'end') {
      await executeEndNode(ctx, node);
      currentId = null; // 终止
    } else if (node.type === 'human') {
      const r = await executeHumanNode(ctx, node);
      if (r === 'wait') {
        // 挂起，退出主循环，保持 waiting_human 状态
        return {
          runId: ctx.runId,
          status: 'waiting_human',
          nodeResults: ctx.nodeResults,
          finalOutput: null,
          durationMs: Date.now() - startedAt.getTime(),
          waitingNodeId: node.id,
          startedAt,
        };
      }
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else {
      // 未知类型，跳过
      currentId = findNextNodeId(ctx, node.id);
    }

    if (currentId && visitedNodes.has(currentId) && nodeMap.get(currentId)?.type !== 'loop') {
      // 检测到非法环（不是回到 loop 节点），终止并报错
      ctx.errors.push(`检测到非法循环，节点 ${currentId} 被重复访问`);
      break;
    }
    if (currentId) visitedNodes.add(currentId);
  }

  if (steps >= MAX_STEPS) {
    ctx.errors.push(`执行步数超过上限 ${MAX_STEPS}，已强制终止`);
  }

  return finishWorkflow(ctx, startedAt);
}

async function finishWorkflow(ctx: ExecContext, startedAt: Date): Promise<RunResult> {
  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();
  const runStatus: 'success' | 'failed' = ctx.errors.length > 0 ? 'failed' : 'success';
  const errorMessage = ctx.errors.length > 0 ? ctx.errors.join('；') : undefined;
  const finalOutput = runStatus === 'success' ? ctx.lastOutput : null;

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
      ctx.runId,
    ],
  );

  // 发射终态事件
  if (runStatus === 'success') {
    emitWorkflowEvent({
      type: 'run_completed',
      run_id: ctx.runId,
      status: 'success',
      final_output: finalOutput,
      duration_ms: durationMs,
    });
  } else {
    emitWorkflowEvent({
      type: 'run_failed',
      run_id: ctx.runId,
      status: 'failed',
      error_message: errorMessage || '执行失败',
      duration_ms: durationMs,
    });
  }

  return {
    runId: ctx.runId,
    status: runStatus,
    finalOutput,
    errorMessage,
    startedAt,
    finishedAt,
    durationMs,
    nodeResults: ctx.nodeResults,
  };
}

// ====== 从 human 节点恢复执行 ======

export interface ResumeHumanParams {
  decision: 'approved' | 'rejected';
  comment?: string;
  modifications?: Record<string, unknown>;
  nodeData?: GraphNode['data']; // 可选，若有则用它的 on_reject / modify_schema 做校验
}

export interface ResumeResult {
  success: boolean;
  error?: string;
  runId: string;
  status?: string;
}

/**
 * 从 human 节点的检查点恢复并继续执行
 * 幂等：如果节点已经被处理（非 waiting_human），直接返回当前状态
 */
export async function resumeFromHuman(
  runId: string,
  humanNodeId: string,
  params: ResumeHumanParams,
): Promise<ResumeResult> {
  await ensureSchema();
  const { decision, comment, modifications = {} } = params;

  // 1. 校验 run 存在且状态正确
  const runRes = await queryDb(
    `SELECT r.id, r.workflow_id, r.status, r.trigger_input, r.waiting_node_id, r.started_at, w.graph_json
     FROM workflow_runs r
     JOIN workflows w ON w.id = r.workflow_id
     WHERE r.id = $1`,
    [runId],
  );
  const rows = runRes.rows as Array<Record<string, unknown>>;
  if (rows.length === 0) {
    return { success: false, error: '运行记录不存在', runId };
  }
  const run = rows[0];

  if (run.status !== 'waiting_human') {
    // 幂等：已处理过，返回当前状态
    return { success: true, runId, status: run.status as string, error: undefined };
  }
  if (run.waiting_node_id !== humanNodeId) {
    return { success: false, error: '等待节点不匹配', runId };
  }

  // 2. 幂等检查：human 节点的 node_run 是否已经不是 waiting_human
  const nodeRunRes = await queryDb(
    `SELECT status, output FROM workflow_node_runs
     WHERE run_id = $1 AND node_id = $2
     ORDER BY started_at DESC LIMIT 1`,
    [runId, humanNodeId],
  );
  const nodeRows = nodeRunRes.rows as Array<Record<string, unknown>>;
  if (nodeRows.length > 0 && nodeRows[0].status !== 'waiting_human') {
    return { success: true, runId, status: run.status as string };
  }

  // 3. 加载 graph
  const graph = run.graph_json as GraphData;
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const humanNode = nodeMap.get(humanNodeId);
  if (!humanNode) {
    return { success: false, error: '节点不存在', runId };
  }

  const approvalMode = (humanNode.data.approval_mode as string) || 'approve_reject';
  const modifySchema = (humanNode.data.modify_schema as string[]) || [];
  const onReject = (humanNode.data.on_reject as string) || 'abort';

  // 4. 校验 modifications 权限
  const modKeys = Object.keys(modifications);
  if (modKeys.length > 0) {
    if (approvalMode !== 'approve_modify') {
      return { success: false, error: '该审批模式不支持修改变量', runId };
    }
    const invalidKeys = modKeys.filter((k) => !modifySchema.includes(k));
    if (invalidKeys.length > 0) {
      return { success: false, error: `无权修改变量：${invalidKeys.join(', ')}`, runId };
    }
  }

  // 5. 读取最新检查点（human 节点的）
  const ckptRes = await queryDb(
    `SELECT state_json FROM workflow_checkpoints
     WHERE run_id = $1 AND node_id = $2
     ORDER BY created_at DESC, id DESC LIMIT 1`,
    [runId, humanNodeId],
  );
  const ckptRows = ckptRes.rows as Array<{ state_json: Record<string, unknown> }>;
  if (ckptRows.length === 0) {
    return { success: false, error: '检查点不存在，无法恢复', runId };
  }
  const stateJson = ckptRows[0].state_json;

  // 6. 构造 human 节点 output
  let humanOutput: Record<string, unknown>;
  if (decision === 'rejected' && onReject === 'fallback_value') {
    // 拒绝 + fallback_value：用配置的 fallback 值作为节点输出
    const fb = humanNode.data.fallback_value;
    humanOutput = {
      decision,
      comment: comment || '',
      approved_by: 'system',
      modifications: {},
      // 直接暴露 fallback_value 作为输出，方便后继引用
      fallback_value: fb ?? null,
      value: fb ?? null,
    };
  } else {
    humanOutput = {
      decision,
      comment: comment || '',
      approved_by: 'system', // 简化，实际应该从用户上下文取
      modifications,
    };
  }

  // 7. 更新 node_run（从 waiting_human 变 success 或 failed）
  const finishedAt = new Date();
  // abort 才标记 failed，continue 和 fallback_value 都标记 success（节点本身算执行完）
  const nodeStatus = decision === 'rejected' && onReject === 'abort' ? 'failed' : 'success';
  const humanError = decision === 'rejected' && onReject === 'abort' ? '人工拒绝' : null;
  try {
    await queryDb(
      `UPDATE workflow_node_runs
       SET status = $3, output = $4::jsonb, error = $5, finished_at = $6,
           duration_ms = EXTRACT(EPOCH FROM ($6 - started_at)) * 1000
       WHERE run_id = $1 AND node_id = $2 AND status = 'waiting_human'`,
      [runId, humanNodeId, nodeStatus, JSON.stringify(humanOutput), humanError, finishedAt],
    );
  } catch (e) {
    console.warn('[resume] update node_run failed:', e instanceof Error ? e.message : String(e));
  }

  // 8. 发射 human_resolved 事件
  emitWorkflowEvent({
    type: 'human_resolved',
    run_id: runId,
    node_id: humanNodeId,
    node_type: 'human',
    decision,
    comment: comment || '',
    modifications,
  });

  // 9. 处理 rejected + on_reject = abort：直接标记 run 为 failed
  if (decision === 'rejected' && onReject === 'abort') {
    try {
      await queryDb(
        `UPDATE workflow_runs SET status = 'failed', error_message = $2, finished_at = $3,
         duration_ms = EXTRACT(EPOCH FROM ($3 - started_at)) * 1000
         WHERE id = $1`,
        [runId, '人工拒绝', finishedAt],
      );
    } catch (e) {
      console.warn('[resume] update run failed:', e instanceof Error ? e.message : String(e));
    }
    emitWorkflowEvent({
      type: 'run_failed',
      run_id: runId,
      error: '人工拒绝',
    });
    return { success: true, runId, status: 'failed' };
  }

  // 10. 重建 context（从检查点）
  const context = { ...stateJson } as Record<string, unknown>;

  // 11. 应用 modifications 到 context 顶层
  for (const [k, v] of Object.entries(modifications)) {
    context[k] = v;
  }

  // 12. 把 human 节点的 output 写入 context（命名空间）
  context[humanNodeId] = humanOutput;

  // 13. 加载历史 nodeResults（用于返回给前端）
  const historyRuns = await queryDb(
    `SELECT * FROM workflow_node_runs WHERE run_id = $1 ORDER BY started_at ASC`,
    [runId],
  );
  const historyRows = historyRuns.rows as Array<Record<string, unknown>>;
  const nodeResults: NodeRunResult[] = historyRows.map((row) => ({
    nodeId: row.node_id as string,
    nodeType: row.node_type as string,
    status: row.status as NodeRunResult['status'],
    input: (row.input as Record<string, unknown>) ?? {},
    output: (row.output as Record<string, unknown>) ?? null,
    error: row.error as string | null | undefined,
    durationMs: (row.duration_ms as number) ?? 0,
    iteration: row.iteration as number | undefined,
  }));

  // 14. 更新 run 状态为 running
  await queryDb(
    `UPDATE workflow_runs SET status = 'running', waiting_node_id = NULL WHERE id = $1`,
    [runId],
  );

  // 15. 重建 ExecContext，从 human 节点的下一个节点继续执行
  const startedAt = new Date(run.started_at as string);
  const ctx: ExecContext = {
    graph,
    nodeMap,
    context,
    lastOutput: humanOutput,
    runId,
    workflowId: run.workflow_id as string,
    nodeResults,
    errors: [],
  };

  // 后台异步继续执行（不阻塞 approve 接口）
  setImmediate(async () => {
    try {
      // 找 human 节点的下一个节点
      const nextId = findNextNodeId(ctx, humanNodeId);
      if (!nextId) {
        // 没有后继，直接结束
        await finishWorkflow(ctx, startedAt);
        return;
      }

      // 从下一个节点开始执行
      const result = await continueWorkflowFrom(ctx, nextId, startedAt);
      void result;
    } catch (err) {
      console.error('[resume] background continue error:', err);
      // 标记失败
      try {
        await queryDb(
          `UPDATE workflow_runs SET status = 'failed', error_message = $2, finished_at = NOW(),
           duration_ms = EXTRACT(EPOCH FROM (NOW() - started_at)) * 1000
           WHERE id = $1`,
          [runId, err instanceof Error ? err.message : String(err)],
        );
      } catch {
        // 忽略
      }
    }
  });

  return { success: true, runId, status: 'running' };
}

/**
 * 从指定节点继续执行工作流（复用主循环逻辑）
 */
async function continueWorkflowFrom(
  ctx: ExecContext,
  startNodeId: string,
  startedAt: Date,
): Promise<RunResult> {
  const { graph, nodeMap } = ctx;
  let currentId: string | null = startNodeId;
  const visitedNodes = new Set<string>();
  const MAX_STEPS = 1000;
  let steps = 0;

  while (currentId && steps < MAX_STEPS) {
    steps++;
    const node = nodeMap.get(currentId);
    if (!node) break;

    if (node.type === 'llm') {
      const r = await executeLlmNode(ctx, node);
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else if (node.type === 'tool') {
      const r = await executeToolNode(ctx, node);
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else if (node.type === 'code') {
      const r = await executeCodeNode(ctx, node);
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else if (node.type === 'condition') {
      const condRes = await executeConditionNode(ctx, node);
      if (condRes.status === 'failed') break;
      currentId = findNextNodeId(ctx, node.id, condRes.takenBranch);
    } else if (node.type === 'loop') {
      const r = await executeLoopNode(ctx, node);
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id, 'exit');
    } else if (node.type === 'end') {
      await executeEndNode(ctx, node);
      currentId = null;
    } else if (node.type === 'human') {
      const r = await executeHumanNode(ctx, node);
      if (r === 'wait') {
        return {
          runId: ctx.runId,
          status: 'waiting_human',
          nodeResults: ctx.nodeResults,
          finalOutput: null,
          durationMs: Date.now() - startedAt.getTime(),
          waitingNodeId: node.id,
          startedAt,
        };
      }
      if (r === 'stop') break;
      currentId = findNextNodeId(ctx, node.id);
    } else {
      currentId = findNextNodeId(ctx, node.id);
    }

    if (currentId && visitedNodes.has(currentId) && nodeMap.get(currentId)?.type !== 'loop') {
      ctx.errors.push(`检测到非法循环，节点 ${currentId} 被重复访问`);
      break;
    }
    if (currentId) visitedNodes.add(currentId);
  }

  if (steps >= MAX_STEPS) {
    ctx.errors.push(`执行步数超过上限 ${MAX_STEPS}，已强制终止`);
  }

  return finishWorkflow(ctx, startedAt);
}
