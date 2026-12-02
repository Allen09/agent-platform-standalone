import { queryDb, assertTablesExist } from '@/lib/db';
import { chatCompletion, chatCompletionStream, resolveDefaultModelName, type ChatContentPart } from '@/lib/litellm';
import { safeEvalBoolean, safeEvalValue, renderTemplate } from '@/lib/safe-expr';
import { emitWorkflowEvent } from './workflow-events';
import { recordAudit, AUDIT } from '@/lib/audit';
import {
  combineParsedFiles,
  parseMaxChars,
  resolveFileInput,
  resolveFileListInput,
  getFileRow,
  isImageMime,
  type FileByteLoader,
  type FileParser,
  type FileRef,
  type ParsedFilePart,
} from '@/lib/file-refs';
import { getFileCapabilities } from '@/lib/file-capability';
import { getModel, invokeModel } from '@/lib/mechanism';
import { resolveDataSourceInputs } from '@/lib/data-sources';
import { executeCode, codeExecMeta } from '@/lib/code-exec';
import { AsyncLocalStorage } from 'node:async_hooks';
import { validateGraph, type GraphData, type GraphNode, type GraphEdge, type BranchSpec } from './workflow-graph';
export { validateGraph };
export type { GraphData, GraphNode, GraphEdge, BranchSpec };

/**
 * 执行持久化上下文（双轨切换）。
 *
 * 内核托管执行（形态 A / 画布）不再写旧 workflow_runs / workflow_node_runs：
 * 运行记录只落 kernel_instances。图执行本身仍然复用同一套节点执行器，
 * 通过 AsyncLocalStorage 声明「本次执行不落旧运行表」，无需把 flag 穿过每一层。
 *
 * 默认（没有 store）= 旧行为（落旧表），保证历史入口在清理前仍可用。
 */
interface PersistScope {
  persist: boolean;
  /** 不落旧表时，用于把节点快照交给内核 checkpoint（人类节点恢复用） */
  onCheckpoint?: (nodeId: string, snapshot: Record<string, unknown>) => void | Promise<void>;
}

const PERSIST_SCOPE = new AsyncLocalStorage<PersistScope>();

function shouldPersist(): boolean {
  return PERSIST_SCOPE.getStore()?.persist !== false;
}

function snapshotContext(context: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(context)) as Record<string, unknown>;
}

/** 已发布且启用、未删除的机理模型 id 集合（保存工作流时用于存在性校验；查询失败降级为空集合） */
export async function loadPublishedMechanismModelIds(): Promise<Set<string>> {
  try {
    const { rows } = await queryDb(
      `SELECT id FROM mechanism_models
       WHERE status = 'published' AND enabled = true AND deleted_at IS NULL AND kind = 'mechanism'`,
    );
    return new Set<string>((rows as { id: string }[]).map((r) => String(r.id)));
  } catch {
    return new Set<string>();
  }
}

/** 已发布且启用的 hybrid 模型 id 集合（hybrid_model 节点专用，与机理节点隔离） */
export async function loadPublishedHybridModelIds(): Promise<Set<string>> {
  try {
    const { rows } = await queryDb(
      `SELECT id FROM mechanism_models
       WHERE status = 'published' AND enabled = true AND deleted_at IS NULL AND kind = 'hybrid'`,
    );
    return new Set<string>((rows as { id: string }[]).map((r) => String(r.id)));
  } catch {
    return new Set<string>();
  }
}

/**
 * 数据源 id → 是否启用（保存工作流时校验节点引用的数据源存在且启用）。
 * 查询失败返回 null，调用方跳过存在性校验（不影响既有工作流保存）。
 */
export async function loadDataSourceStates(): Promise<Map<string, boolean> | null> {
  try {
    const { rows } = await queryDb('SELECT id, enabled FROM mechanism_data_sources');
    return new Map<string, boolean>(
      (rows as { id: string; enabled: boolean }[]).map((r) => [String(r.id), Boolean(r.enabled)]),
    );
  } catch {
    return null;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * LLM 节点输出上限。
 * 思考型模型（Qwen3 等）会先输出 reasoning_content 再输出正文，
 * 上限过小（如 1024）时会被思考占满，正文为空且 finish_reason=length。
 */
const LLM_MAX_TOKENS = 8192;

// ========== Phase 5 批次2: 共享黑板（Blackboard） ==========

type BlackboardOpName = 'set' | 'append' | 'merge' | 'remove' | 'get';

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  for (const [k, sv] of Object.entries(source)) {
    const tv = target[k];
    if (
      sv && typeof sv === 'object' && !Array.isArray(sv) &&
      tv && typeof tv === 'object' && !Array.isArray(tv)
    ) {
      deepMerge(tv as Record<string, unknown>, sv as Record<string, unknown>);
    } else {
      target[k] = sv;
    }
  }
  return target;
}

/**
 * 一次顶层协作 run 持有一块共享黑板。
 * - parallel 分支 / subgraph(share_blackboard) / agent_call(share_blackboard 默认 true) 共用同一块。
 * - 严格按顶层 run 隔离；每次写操作落 blackboard_ops 供追溯。
 */
class Blackboard {
  state: Record<string, unknown> = {};
  constructor(
    private runId: string,
    private teamId: string | null = null,
    private persist = true,
    initial: Record<string, unknown> = {},
  ) {
    this.state = deepMerge({}, initial);
  }

  private async log(
    op: BlackboardOpName,
    key: string,
    value: unknown,
    byNode?: string,
    byAgent?: string,
  ): Promise<void> {
    if (!this.persist) return;
    try {
      await queryDb(
        `INSERT INTO blackboard_ops (id, run_id, team_id, op, key, value, by_node, by_agent)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
        [genId('bb'), this.runId, this.teamId, op, key, JSON.stringify(value ?? null), byNode ?? null, byAgent ?? null],
      );
    } catch (e) {
      // 黑板追溯失败不阻断主流程
      console.warn('[blackboard] persist warning:', e instanceof Error ? e.message : String(e));
    }
  }

  async get(key: string, fallback: unknown = null, byNode?: string, byAgent?: string): Promise<unknown> {
    const exists = Object.prototype.hasOwnProperty.call(this.state, key);
    const value = exists ? this.state[key] : fallback;
    if (this.persist) await this.log('get', key, { exists, value }, byNode, byAgent);
    return value;
  }

  async set(key: string, value: unknown, byNode?: string, byAgent?: string): Promise<unknown> {
    this.state[key] = value;
    await this.log('set', key, value, byNode, byAgent);
    return value;
  }

  async append(key: string, value: unknown, byNode?: string, byAgent?: string): Promise<unknown> {
    const cur = this.state[key];
    const arr = Array.isArray(cur) ? [...cur] : cur === undefined ? [] : [cur];
    arr.push(value);
    this.state[key] = arr;
    await this.log('append', key, arr, byNode, byAgent);
    return arr;
  }

  async merge(key: string, value: unknown, byNode?: string, byAgent?: string): Promise<unknown> {
    const cur = this.state[key];
    // 双方校验：键现有值与传入值都必须允许深合并（普通对象；键不存在/null 视为可初始化）
    const curPlain = cur === null || cur === undefined || (typeof cur === 'object' && !Array.isArray(cur));
    if (!curPlain) {
      const actual = Array.isArray(cur) ? 'array' : typeof cur;
      throw new Error(`blackboard.merge 要求对象，但当前键 ${key} 的值为 ${actual}`);
    }
    if (!(value && typeof value === 'object' && !Array.isArray(value))) {
      // 非对象 merge 明确报错（要求对象深合并）
      throw new Error(
        `blackboard.merge 期望对象值，收到 ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
      );
    }
    const base =
      cur === null || cur === undefined ? {} : { ...(cur as Record<string, unknown>) };
    deepMerge(base, value as Record<string, unknown>);
    this.state[key] = base;
    await this.log('merge', key, base, byNode, byAgent);
    return base;
  }

  async remove(key: string, byNode?: string, byAgent?: string): Promise<unknown> {
    const existed = Object.prototype.hasOwnProperty.call(this.state, key);
    const old = existed ? this.state[key] : null;
    delete this.state[key];
    await this.log('remove', key, { existed, old }, byNode, byAgent);
    return old;
  }

  snapshot(): Record<string, unknown> {
    return structuredClone(this.state);
  }
}


// ========== Schema 校验（运行时只读，不执行 DDL） ==========
// 所有表结构由 `pnpm run db:init` 一次性创建：
//   - 001_core_tables.sql: workflows / workflow_runs / workflow_node_runs ...
//   - 003_app_runtime_schema.sql: blackboard_ops / workflow_branch_runs /
//     workflow_checkpoints / workflow_versions / 外键与索引
let schemaEnsured = false;

export async function ensureSchema(): Promise<void> {
  if (schemaEnsured) return;
  await assertTablesExist([
    'workflows',
    'workflow_runs',
    'workflow_node_runs',
    'workflow_versions',
    'workflow_checkpoints',
    'workflow_branch_runs',
    'blackboard_ops',
  ]);
  schemaEnsured = true;
}

// ========== 类型定义 ==========
// GraphNode / GraphEdge / GraphData / BranchSpec 已移至 ./workflow-graph.ts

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

// ========== Phase 5: 运行时词法作用域 ==========

interface RuntimeScope {
  vars: Record<string, unknown>;
  parent: RuntimeScope | null;
  // 用于记录 / 下钻的元信息
  kind: 'root' | 'branch' | 'subgraph';
  ownerId: string; // parallel / subgraph 节点 id（root 为 'root'）
  depth: number;
  path: string[]; // scope_path 片段
}

function createRootScope(triggerInput: Record<string, unknown>): RuntimeScope {
  return {
    vars: {
      sys: { query: triggerInput.query ?? '', ...(triggerInput.sys as object || {}) },
      env: (triggerInput.env as Record<string, unknown>) || {},
    },
    parent: null,
    kind: 'root',
    ownerId: 'root',
    depth: 0,
    path: [],
  };
}

function createChildScope(
  parent: RuntimeScope,
  kind: 'branch' | 'subgraph',
  ownerId: string,
  branchId?: string,
): RuntimeScope {
  const seg = kind === 'branch' ? `branch:${ownerId}/${branchId}` : `subgraph:${ownerId}`;
  return {
    vars: {},
    parent,
    kind,
    ownerId,
    depth: parent.depth + 1,
    path: [...parent.path, seg],
  };
}

// 作用域链读取视图（lexical lookup）。写操作落到声明节点所在的最内层。
function scopeView(scope: RuntimeScope): Record<string, unknown> {
  const proxy: Record<string, unknown> = new Proxy(scope.vars, {
    get(target, prop) {
      if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
      if (scope.parent) return scopeView(scope.parent)[prop as string];
      return undefined;
    },
    has(target, prop) {
      if (prop in target) return true;
      if (scope.parent) return prop in scopeView(scope.parent);
      return false;
    },
    set(target, prop, value) {
      (target as Record<string | symbol, unknown>)[prop] = value;
      return true;
    },
    getOwnPropertyDescriptor(target, prop) {
      if (prop in target) return Object.getOwnPropertyDescriptor(target, prop);
      if (scope.parent) {
        return Object.getOwnPropertyDescriptor(scopeView(scope.parent), prop);
      }
      return undefined;
    },
    ownKeys(target) {
      const keys = new Set<string | symbol>(Reflect.ownKeys(target));
      let p = scope.parent;
      while (p) {
        for (const k of Reflect.ownKeys(p.vars)) keys.add(k);
        p = p.parent;
      }
      return Array.from(keys);
    },
  });
  return proxy;
}

function scopePath(scope: RuntimeScope): string {
  return scope.path.join('/');
}

// 把节点输出写入当前作用域（context 是只读视图，所有写操作必须落到 scope.vars）
function setScopeValue(ctx: ExecContext, key: string, value: unknown): void {
  if (ctx.scope) ctx.scope.vars[key] = value;
  ctx.context[key] = value; // 兼容直接持有 context 快照的旧调用
}

function unique<T>(arr: T[]): T[] {
  return Array.from(new Set(arr));
}

// 串行/并行分支统一入口：多个起点各自跑一条链（复用同一 scope）。
async function runBranches(p: FrameParams, startIds: string[]): Promise<ChainResult> {
  if (startIds.length === 0) return { terminal: 'continue' };
  if (startIds.length === 1) return runChain(p, startIds[0]);
  const results = await Promise.all(startIds.map((id) => runChain(p, id)));
  // 任一终态优先返回；否则 continue
  const wait = results.find((r) => r.terminal === 'wait');
  if (wait) return wait;
  const failed = results.find((r) => r.terminal === 'stop' && r.error);
  if (failed) return failed;
  const stopped = results.find((r) => r.terminal === 'stop');
  if (stopped) return stopped;
  return { terminal: 'continue' };
}

// 从检查点快照重建根作用域（快照是作用域视图的平铺 JSON，全部回填到根作用域）
function rebuildRootScope(snapshot: Record<string, unknown>): RuntimeScope {
  const scope = createRootScope({});
  for (const [k, v] of Object.entries(snapshot)) {
    if (k === 'sys' || k === 'env') continue;
    scope.vars[k] = v;
  }
  return scope;
}

// 正常收尾（无显式 End 命中但链已走完）：以 query/最近输出作为结果
async function finalizeRun(p: FrameParams, startedAt: Date): Promise<void> {
  const view = scopeView(p.scope);
  const finalOutput = view.__finalOutput__ ?? view.query ?? null;
  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();
  await queryDb(
    `UPDATE workflow_runs
       SET status = 'success', final_output = $1::jsonb, finished_at = $2, duration_ms = $3,
           parallel_count = $4, total_branch_count = $5, subgraph_count = $6
     WHERE id = $7`,
    [
      finalOutput !== null ? JSON.stringify(finalOutput) : null,
      finishedAt,
      durationMs,
      p.counters.parallel,
      p.counters.branches,
      p.counters.subgraph,
      p.runId,
    ],
  );
  emitWorkflowEvent({
    type: 'run_completed',
    run_id: p.runId,
    status: 'success',
    final_output: finalOutput,
    duration_ms: durationMs,
  });
}

async function applyTerminal(p: FrameParams, cr: ChainResult, startedAt: Date): Promise<void> {
  if (cr.terminal === 'wait') {
    await queryDb(
      `UPDATE workflow_runs SET status = 'waiting_human', waiting_node_id = $1 WHERE id = $2`,
      [cr.waitingNodeId, p.runId],
    );
    emitWorkflowEvent({ type: 'human_waiting', run_id: p.runId, node_id: cr.waitingNodeId });
    return;
  }
  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();
  if (cr.terminal === 'stop' && cr.error) {
    await queryDb(
      `UPDATE workflow_runs SET status = 'failed', error_message = $1, finished_at = $2, duration_ms = $3 WHERE id = $4`,
      [cr.error, finishedAt, durationMs, p.runId],
    );
    emitWorkflowEvent({
      type: 'run_failed',
      run_id: p.runId,
      status: 'failed',
      error_message: cr.error,
      duration_ms: durationMs,
    });
    return;
  }
  // end / 正常停止
  await finalizeRun(p, startedAt);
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
  const result = expr.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, path: string) => {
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
// 支持点路径与方括号下标：blackboard.k / blackboard['my key'] / arr[0]
function evaluateExpr(tpl: string, context: Record<string, unknown>): unknown {
  const trimmed = tpl.trim();
  const m = trimmed.match(/^\{\{\s*([\w.$]+(?:\[(?:'[^']*'|"[^"]*"|\d+)\])*)\s*\}\}$/);
  if (m) {
    return resolveBracketPath(m[1], context);
  }
  // 多变量或混合字符串：用 renderTemplate 返回字符串
  return renderTemplate(tpl, context);
}

// 解析 a.b['c'][0] 形式路径
function resolveBracketPath(path: string, context: Record<string, unknown>): unknown {
  const segs: Array<string | number> = [];
  const re = /([\w$]+)|\['([^']*)'\]|\["([^"]*)"\]|\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(path)) !== null) {
    if (match[1] !== undefined) segs.push(match[1]);
    else if (match[2] !== undefined) segs.push(match[2]);
    else if (match[3] !== undefined) segs.push(match[3]);
    else if (match[4] !== undefined) segs.push(Number(match[4]));
  }
  let cur: unknown = context;
  for (const seg of segs) {
    if (cur && typeof cur === 'object') {
      cur = (cur as Record<string | number, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

// validateGraph 已移至 ./workflow-graph.ts（纯函数，无 IO）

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
  // === Phase 5: 作用域 / 并行 / 子图 ===
  scope?: RuntimeScope;
  containerId?: string; // 当前所在 parallel / subgraph 节点 id
  branchId?: string; // 当前所在分支 id
  abortSignal?: AbortSignal;
  counters?: RunCounters;
  subgraphInstanceId?: string;
  // === Phase 5 批次2: 黑板 / 多智能体 ===
  blackboard?: Blackboard;
  teamId?: string | null;
  rootRunId?: string; // 顶层协作 run id（被调 Agent 的内部运行复用同一黑板/事件域）
  currentAgentId?: string | null; // 当前 frame 正在执行的被调 Agent（用于 node_runs 标记）
  currentAgentName?: string | null;
  agentInstanceId?: string | null; // 本次 agent_call 的实例标识（下钻）
  callerNodeRunId?: string | null; // agent_call 节点本身的 node_run id
  actorUserId?: string | null; // 顶层发起者（审计 actor_id）
  /** 文件内容读取能力（由 node 运行时路由注入；引擎自身不依赖文件系统） */
  loadFileBytes?: FileByteLoader;
  /** 文件文本解析能力（PDF/DOCX/文本，由 node 运行时路由注入） */
  parseFile?: FileParser;
}

interface RunCounters {
  parallel: number;
  branches: number;
  subgraph: number;
  agentCall: number;
  blackboardOps: number;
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
  let nodeExtra: Record<string, unknown> | undefined;
  let status: 'success' | 'failed' = 'success';

  // 发射 node_started 事件
  emitWorkflowEvent({
    type: 'node_started',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: node.type,
    node_label: node.data.label || node.id,
    iteration: iteration ?? null,
    scope_path: ctx.scope ? scopePath(ctx.scope) : null,
    container_id: ctx.containerId ?? null,
    branch_id: ctx.branchId ?? null,
  });

  try {
    const r = await executor();
    nodeOutput = r.output;
    nodeExtra = r.extra;
  } catch (err) {
    status = 'failed';
    nodeError = err instanceof Error ? err.message : String(err);
    const extra = (err as { extra?: Record<string, unknown> } | null)?.extra;
    if (extra) nodeExtra = extra;
  }

  const durationMs = Date.now() - nodeStart;
  const nodeFinishedAt = new Date();
  const nodeStartedAt = new Date(nodeStart);
  const sPath = ctx.scope ? scopePath(ctx.scope) : null;
  const sgDepth = ctx.scope ? ctx.scope.depth : 0;

  // 执行元信息（code 节点的 stdout/stderr/耗时/沙箱能力）只落运行记录，不污染下游变量
  const persistedOutput = nodeExtra === undefined
    ? nodeOutput
    : nodeOutput && typeof nodeOutput === 'object' && !Array.isArray(nodeOutput)
      ? { ...(nodeOutput as Record<string, unknown>), __code_exec__: nodeExtra }
      : { __code_exec__: nodeExtra };

  // 落库（内核托管执行时不写旧运行表，运行记录只落 kernel_instances）
  const isInsideSubgraph = (ctx.scope?.kind === 'subgraph') && !!ctx.subgraphInstanceId;
  const insideAgent = !!ctx.currentAgentId && !!ctx.agentInstanceId;
  if (shouldPersist()) {
    await queryDb(
    `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms, iteration, scope_path, container_id, branch_id, subgraph_depth, parent_node_run_id, sub_workflow_id, agent_id, agent_name, caller_node_run_id, agent_instance_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
    [
      nodeRunId,
      ctx.runId,
      node.id,
      node.type,
      status,
      JSON.stringify(nodeInput),
      JSON.stringify(persistedOutput),
      nodeError || null,
      nodeStartedAt,
      nodeFinishedAt,
      durationMs,
      iteration ?? null,
      sPath,
      ctx.containerId ?? null,
      ctx.branchId ?? null,
      sgDepth,
      isInsideSubgraph ? ctx.subgraphInstanceId ?? null : null,
      isInsideSubgraph ? ctx.workflowId === '__inline__' ? null : ctx.workflowId : null,
      insideAgent ? ctx.currentAgentId : null,
      insideAgent ? ctx.currentAgentName : null,
      insideAgent ? ctx.callerNodeRunId ?? null : null,
      insideAgent ? ctx.agentInstanceId : null,
    ],
  );
  }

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
      node_label: node.data.label || node.id,
      iteration: iteration ?? null,
      output: nodeOutput,
      duration_ms: durationMs,
      scope_path: sPath,
      container_id: ctx.containerId ?? null,
      branch_id: ctx.branchId ?? null,
    });
    // 节点成功后写检查点（异步 fire-and-forget，不阻塞主流程）
    void writeCheckpoint(ctx, node.id, iteration);
  } else {
    emitWorkflowEvent({
      type: 'node_failed',
      run_id: ctx.runId,
      node_id: node.id,
      node_type: node.type,
      node_label: node.data.label || node.id,
      iteration: iteration ?? null,
      error: nodeError || '',
      duration_ms: durationMs,
      scope_path: sPath,
      container_id: ctx.containerId ?? null,
      branch_id: ctx.branchId ?? null,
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
  const scope = PERSIST_SCOPE.getStore();
  if (scope?.persist === false) {
    // 内核托管：不落旧 checkpoint 表，把快照交给内核 checkpoint（人类节点恢复依赖它）
    if (!scope.onCheckpoint) return;
    try {
      await scope.onCheckpoint(nodeId, snapshotContext(ctx.context));
    } catch (e) {
      console.warn(
        `[checkpoint] kernel checkpoint failed for run=${ctx.runId} node=${nodeId}:`,
        e instanceof Error ? e.message : String(e),
      );
    }
    return;
  }
  try {
    const checkpointId = `ckpt_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
    // 深拷贝 context（防止后续修改影响快照）
    const snapshot = snapshotContext(ctx.context);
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
      setScopeValue(ctx, k, v);
    }
  }
  // 2) 节点命名空间
  setScopeValue(ctx, node.id, output);
  ctx.lastOutput = output.output ?? output;
  return 'continue';
}

// LLM 流式调用辅助：流式读取模型服务 SSE，逐 token 发 llm_chunk 事件，返回完整文本
async function streamLlmCall(
  ctx: ExecContext,
  nodeId: string,
  model: string,
  messages: Array<{ role: string; content: string | ChatContentPart[] }>,
  options: { temperature?: number; max_tokens?: number } = {},
): Promise<string> {
  const result = await chatCompletionStream(model, messages as never, { ...options, source: 'workflow', runId: ctx.runId } as never);
  if (!result.success || !result.stream) {
    // 流式失败，回退到非流式
    const fallback = await chatCompletion(model, messages as never, { ...options, source: 'workflow', runId: ctx.runId } as never);
    if (!fallback.success || !fallback.data) {
      throw new Error(fallback.error?.message || 'LLM 调用失败');
    }
    const content = fallback.data.content || '';
    if (!content.trim()) {
      throw new Error('模型返回空内容（非流式回退），请检查模型输出上限或模型思考模式配置');
    }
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
  let reasoningChars = 0;
  let finishReason = '';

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
          const choice = data?.choices?.[0];
          if (choice?.finish_reason) finishReason = String(choice.finish_reason);
          // 思考型模型先输出 reasoning_content，单独计数用于识别「正文为空」
          const reasoningDelta = choice?.delta?.reasoning_content;
          if (typeof reasoningDelta === 'string') reasoningChars += reasoningDelta.length;
          const delta = choice?.delta?.content;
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
    if (!fullContent.trim()) {
      if (reasoningChars > 0) {
        throw new Error(
          `模型只返回了思考内容（${reasoningChars} 字）而正文为空${finishReason === 'length' ? '，思考已占满输出上限' : ''}。请提高 LLM 节点输出上限或在模型侧关闭思考模式`,
        );
      }
      throw new Error(`模型返回空内容（finish_reason=${finishReason || 'unknown'}）`);
    }
    return fullContent;
  } finally {
    reader.releaseLock();
  }
}

// ====== LLM 节点多模态附件 ======

/** 把节点配置的 attach_files 表达式求值为文件引用列表（可为单个 / 数组 / JSON 数组字符串 / 逗号分隔） */
async function resolveAttachFiles(
  raw: unknown,
  context: Record<string, unknown>,
): Promise<FileRef[]> {
  const value = evaluateExprOrConst(raw, context);
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value) || (typeof value === 'string' && (value.trim().startsWith('[') || value.includes(',')))) {
    return resolveFileListInput(value);
  }
  return [await resolveFileInput(value)];
}

/** 把图片附件转成 OpenAI 兼容的 image_url 分片；非图片类型直接报错（解析交给 file_parse 节点） */
async function buildAttachmentParts(
  ctx: ExecContext,
  refs: FileRef[],
): Promise<ChatContentPart[]> {
  if (refs.length === 0) return [];
  if (!ctx.loadFileBytes) {
    throw new Error('当前运行环境无法读取文件内容，请确认服务以 node 运行时启动');
  }
  const parts: ChatContentPart[] = [];
  for (const ref of refs) {
    if (!isImageMime(ref.mime)) {
      throw new Error(
        `LLM 节点暂只支持图片附件：「${ref.filename}」为 ${ref.mime}，PDF/文档请先经 file_parse 节点解析为文本`,
      );
    }
    const row = await getFileRow(ref.file_id);
    if (!row) throw new Error(`文件不存在或已删除：${ref.file_id}`);
    const payload = await ctx.loadFileBytes(row);
    parts.push({ type: 'image_url', image_url: { url: payload.dataUrl } });
  }
  return parts;
}

/** 组装用户消息内容：有图片附件时使用多模态分片数组 */
async function buildLlmUserContent(
  ctx: ExecContext,
  node: GraphNode,
  renderedPrompt: string,
): Promise<string | ChatContentPart[]> {
  const refs = await resolveAttachFiles(node.data.attach_files, ctx.context);
  const imageParts = await buildAttachmentParts(ctx, refs);
  if (imageParts.length === 0) return renderedPrompt;
  return [{ type: 'text', text: renderedPrompt }, ...imageParts];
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
    attach_files: node.data.attach_files,
  };

  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const temperature = typeof node.data.temperature === 'number' ? node.data.temperature : 0.7;
    const modelAlias = String(node.data.model_alias || '').trim();
    if (!modelAlias) {
      throw new Error('LLM 节点未选择模型别名，请在配置面板中选择可用别名');
    }
    const model = modelAlias;

    const userContent = await buildLlmUserContent(ctx, node, renderedPrompt);
    const content = await streamLlmCall(ctx, node.id, model, [
      { role: 'user', content: userContent },
    ], { temperature, max_tokens: LLM_MAX_TOKENS });

    return { output: { output: content } };
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  setScopeValue(ctx, node.id, r.output);
  ctx.lastOutput = (r.output as Record<string, unknown>)?.output ?? r.output;
  return 'continue';
}

// ====== 文件解析节点（PDF / DOCX / 文本 → 纯文本） ======
async function executeFileParseNode(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  const source = node.data.file_source;
  const outName = String(node.data.parse_output_name || 'text').trim() || 'text';
  const configuredMax = Number(node.data.parse_max_chars);
  const maxChars = Number.isFinite(configuredMax) && configuredMax > 0 ? Math.floor(configuredMax) : parseMaxChars();

  // 审计用：文件 id 与解析摘要（runAndRecord 内部闭包填写）
  let parsedFileIds: string[] = [];
  let parsedMeta: Record<string, unknown> = {};

  const r = await runAndRecord(
    ctx,
    node,
    { file_source: source, output_name: outName, max_chars: maxChars },
    async () => {
      if (!ctx.parseFile) {
        throw new Error('当前运行环境无法读取文件内容，请确认服务以 node 运行时启动');
      }
      const refs = await resolveAttachFiles(source, ctx.context);
      if (refs.length === 0) {
        throw new Error('未指定待解析的文件，请填写文件表达式（如 {{start_1.photo}}）');
      }

      // 逐文件解析：单个失败时给出带文件名的中文错误
      const parts: ParsedFilePart[] = [];
      for (const ref of refs) {
        const row = await getFileRow(ref.file_id);
        if (!row) throw new Error(`文件不存在或已删除：${ref.file_id}`);
        try {
          const parsed = await ctx.parseFile(row, { maxChars });
          parts.push({ ...parsed });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(`解析文件「${ref.filename}」失败：${reason}`);
        }
      }

      // 多文件按「【文件名】\n内容」拼接，总长度受 maxChars 约束
      const combined = combineParsedFiles(parts, maxChars);
      parsedFileIds = refs.map((ref) => ref.file_id);
      const first = parts[0];
      parsedMeta = {
        file_ids: parsedFileIds,
        file_count: parts.length,
        files: combined.files,
        truncated: combined.truncated,
        chars: combined.text.length,
        ...(parts.length === 1
          ? {
              file_id: parsedFileIds[0],
              filename: first.filename,
              mime: first.mime,
              kind: first.kind,
              pages: first.pages ?? null,
            }
          : {}),
      };

      const output: Record<string, unknown> = {
        [outName]: combined.text,
        truncated: combined.truncated,
        chars: combined.text.length,
        file_count: parts.length,
        files: combined.files,
      };
      // 单文件时保留原扁平字段，兼容既有下游引用
      if (parts.length === 1) {
        output.filename = first.filename;
        output.mime = first.mime;
        output.kind = first.kind;
        output.pages = first.pages ?? null;
      }
      return { output };
    },
  );

  // 文件解析审计（成功/失败都记，便于追溯敏感文档的读取行为）
  await recordAudit({
    action: AUDIT.FILE_PARSE,
    actor: ctx.actorUserId ? { id: ctx.actorUserId } : null,
    resourceType: 'file',
    resourceId: parsedFileIds.length === 1 ? parsedFileIds[0] : null,
    result: r.status === 'failed' ? 'failure' : 'success',
    errorMsg: r.status === 'failed' ? r.error ?? null : null,
    detail: {
      workflow_id: ctx.workflowId,
      run_id: ctx.runId,
      node_id: node.id,
      node_label: node.data.label ?? null,
      output_name: outName,
      max_chars: maxChars,
      ...parsedMeta,
    },
  }).catch(() => undefined);

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  const output = r.output as Record<string, unknown>;
  setScopeValue(ctx, node.id, output);
  // 文本同时平铺到当前作用域，下游可直接 {{text}} 引用
  setScopeValue(ctx, outName, output[outName]);
  ctx.lastOutput = output[outName] ?? output;
  return 'continue';
}

// ====== 文件上传节点（把已上传文件的引用作为参数传给下游） ======
async function executeFileUploadNode(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  const fileId = String(node.data.upload_file_id ?? '').trim();

  const r = await runAndRecord(
    ctx,
    node,
    { file_id: fileId },
    async () => {
      if (!fileId) {
        throw new Error('文件上传节点未上传文件，请在节点配置面板上传');
      }
      const row = await getFileRow(fileId);
      if (!row) throw new Error(`文件不存在或已删除：${fileId}`);
      if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
        throw new Error(`文件已过期：${row.filename}（上传后仅保留有限天数，请在配置面板重新上传）`);
      }
      return {
        output: {
          file_id: row.id,
          filename: row.filename,
          mime: row.mime,
          size_bytes: Number(row.size_bytes),
          sha256: row.sha256,
          expires_at: row.expires_at,
        },
      };
    },
  );

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  setScopeValue(ctx, node.id, r.output);
  ctx.lastOutput = r.output;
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

  // 插入 waiting_human 状态的 node_run 记录（内核托管执行时跳过旧运行表）
  const nodeRunId = `nr_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
  const nodeStartedAt = new Date();
  if (shouldPersist()) {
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

// ====== 机理模型节点（进程内调用，结果写入 mechanism_model_invocations） ======
async function executeMechanismNode(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  const isHybridNode = node.type === 'hybrid_model';
  const modelId = String(node.data.mechanism_model_id ?? '').trim();
  const versionPolicy =
    String(node.data.version_policy ?? 'latest_published').trim() === 'pinned'
      ? ('pinned' as const)
      : ('latest_published' as const);
  const pinnedRaw = node.data.pinned_version;
  const pinnedVersion =
    pinnedRaw === undefined || pinnedRaw === null || String(pinnedRaw).trim() === ''
      ? undefined
      : Number(pinnedRaw);
  const lineRaw = String(node.data.line_id ?? '').trim();
  const lineId = lineRaw ? (lineRaw.startsWith('{{') ? String(renderTemplate(lineRaw, ctx.context)) : lineRaw) : null;
  const strictUnit = Boolean(node.data.strict_unit);

  const mapping = (node.data.mechanism_input_mapping ?? {}) as Record<string, unknown>;
  const inputs: Record<string, unknown> = {};
  for (const [code, tpl] of Object.entries(mapping)) {
    const v = evaluateExprOrConst(tpl, ctx.context);
    // 数字字符串归一为数值，避免量纲校验把 "1500" 当作非数值
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
      inputs[code] = Number(v);
    } else {
      inputs[code] = v;
    }
  }
  const paramsOverride = (node.data.mechanism_params ?? {}) as Record<string, unknown>;
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(paramsOverride)) {
    params[k] = evaluateExprOrConst(v, ctx.context);
  }

  // 可选数据源：运行期先拉取值铺底，节点映射/显式输入优先覆盖
  const dataSourceId = String(node.data.mechanism_data_source_id ?? '').trim() || null;
  const sourceQuery = (node.data.mechanism_source_query ?? {}) as Record<string, unknown>;
  const rawSourceValues = node.data.mechanism_source_values;
  const sourceValues =
    rawSourceValues && typeof rawSourceValues === 'object' && !Array.isArray(rawSourceValues)
      ? (rawSourceValues as Record<string, unknown>)
      : {};
  // workflow 数据源未配置 field_mapping 时按变量编码从节点上下文同名取值：
  // 编码集合 = 节点映射/参数/自带值里的编码 ∪ 上下文中已平铺的标量键（排除 sys/env 等系统命名空间）
  const sourceCodes = new Set<string>([
    ...Object.keys(inputs),
    ...Object.keys(params),
    ...Object.keys(sourceValues),
  ]);
  for (const [key, value] of Object.entries(ctx.context)) {
    if (key === 'sys' || key === 'env' || key === 'blackboard' || key === 'loop') continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      sourceCodes.add(key);
    }
  }
  const codes = Array.from(sourceCodes);

  const r = await runAndRecord(
    ctx,
    node,
    {
      model_id: modelId,
      version_policy: versionPolicy,
      pinned_version: pinnedVersion ?? null,
      line_id: lineId,
      strict_unit: strictUnit,
      inputs,
      data_source_id: dataSourceId,
      source_query: sourceQuery,
      source_values: sourceValues,
    },
    async () => {
      if (!modelId) throw new Error(isHybridNode ? '未选择 hybrid 模型，请在配置面板中选择已发布 hybrid 模型' : '未选择机理模型，请在配置面板中选择已发布模型');
      if (versionPolicy === 'pinned' && pinnedVersion === undefined) {
        throw new Error('version_policy=pinned 时必须指定版本号');
      }
      // 节点类型与模型 kind 必须严格匹配：hybrid_model ↔ kind=hybrid，mechanism_model ↔ kind=mechanism
      const detail = await getModel(modelId);
      if (!detail) throw new Error(`模型不存在：${modelId}`);
      if (isHybridNode && detail.kind !== 'hybrid') {
        throw new Error('hybrid_model 节点必须绑定 kind=hybrid 的模型');
      }
      if (!isHybridNode && detail.kind === 'hybrid') {
        throw new Error('mechanism_model 节点必须绑定 kind=mechanism 的模型，hybrid 模型请使用 hybrid_model 节点');
      }
      // 数据源拉取 + 合并：映射出的节点输入 > 数据源值；未选数据源时 inputs 原样传入。
      // 传入节点上下文后，workflow provider 才能按 field_mapping（变量编码 → 上下文路径）取值。
      const resolved = await resolveDataSourceInputs(dataSourceId, inputs, {
        values: sourceValues,
        context: ctx.context,
        codes,
        query: sourceQuery,
        manualParams: params,
      });
      const res = await invokeModel({
        modelId,
        versionPolicy,
        version: pinnedVersion,
        lineId,
        inputs: resolved.inputs,
        params: resolved.params,
        strictUnit,
        source: 'workflow',
        dataSourceId: resolved.data_source_id,
        workflowId: ctx.workflowId && ctx.workflowId !== '__inline__' ? ctx.workflowId : null,
        runId: ctx.rootRunId ?? ctx.runId,
        nodeId: node.id,
        agentId: ctx.currentAgentId ?? null,
        actor: ctx.actorUserId ? { id: ctx.actorUserId } : null,
      });
      return {
        output: {
          ...res.result.outputs,
          __mechanism: {
            model_id: res.model.id,
            version: res.version.version,
            invocation_id: res.invocation_id,
            data_source_id: resolved.data_source_id,
            data_source_name: resolved.data_source_name,
            output_meta: res.result.output_meta,
            unit_warnings: res.result.unit_warnings,
          },
          ...(res.result.hybrid
            ? {
                __hybrid: {
                  mode: (res.version.hybrid_plan as Record<string, unknown> | undefined)?.mode ?? null,
                  degraded: res.result.hybrid.degraded,
                  fallback_used: res.result.hybrid.fallback_used,
                  llm_model: res.result.hybrid.llm_model,
                  steps: res.result.hybrid.steps,
                },
              }
            : {}),
        },
      };
    },
  );

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  setScopeValue(ctx, node.id, r.output);
  ctx.lastOutput = r.output;
  return 'continue';
}

async function executeToolNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'continue' | 'stop'> {
  const nodeInput = { tool_id: node.data.tool_id, params: node.data.params, param_mapping: node.data.param_mapping };
  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const toolId = node.data.tool_id;
    if (!toolId) throw new Error('Tool 节点未配置工具');

    const inputArgs: Record<string, unknown> = {};
    // 静态参数（画布表单常用 params）
    const staticParams = (node.data.params || {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(staticParams)) {
      inputArgs[k] = typeof v === 'string' ? evaluateExpr(v, ctx.context) : v;
    }
    // 参数映射（param_mapping）
    const paramMapping = (node.data.param_mapping || {}) as Record<string, unknown>;
    for (const [key, tpl] of Object.entries(paramMapping)) {
      inputArgs[key] = typeof tpl === 'string' ? evaluateExpr(tpl, ctx.context) : tpl;
    }

    const toolRes = await queryDb('SELECT * FROM mcp_tools WHERE id = $1', [toolId]);
    if (toolRes.rows.length === 0) throw new Error(`工具不存在：${toolId}`);
    const tool = toolRes.rows[0] as Record<string, unknown>;
    if (tool.status !== 'enabled') throw new Error('工具已禁用');

    const sourceService = tool.source_service as string;

    // 内置/桩工具：无外部连接，直接返回确定性结果，便于本地与离线验收
    if (!sourceService || sourceService === 'builtin' || sourceService === 'local') {
      const ms = Number(inputArgs.ms ?? 0);
      if (ms > 0) await sleep(ms);
      if (inputArgs.fail === true || inputArgs.fail === 'true') {
        throw new Error(typeof inputArgs.fail_reason === 'string' ? inputArgs.fail_reason : '内置工具模拟失败');
      }
      return {
        output: {
          ok: true,
          tag: inputArgs.tag ?? null,
          echoed: inputArgs,
          executed_at: new Date().toISOString(),
        },
      };
    }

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
  setScopeValue(ctx, node.id, r.output);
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
    return { output: evaluateExprOrConst(expr, ctx.context) };
  });

  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  setScopeValue(ctx, node.id, r.output);
  const finalVal = (r.output as Record<string, unknown>)?.output ?? r.output;
  ctx.lastOutput = finalVal;
  // 记录到当前作用域，供 subgraph 读取终态
  if (ctx.scope) ctx.scope.vars.__finalOutput__ = finalVal;
  return 'stop'; // end 节点终止
}

/**
 * Code 节点真实执行（受限执行）。
 * 输入上下文 = 当前作用域视图（与其它节点一致，可直接引用上游节点输出）；
 * 脚本从 stdin 读取 {context, inputs}，stdout 输出单个 JSON 对象作为节点输出。
 */
async function runCodeNode(
  ctx: ExecContext,
  node: GraphNode,
  iteration?: number,
): Promise<'continue' | 'stop'> {
  const language = node.data.code_language === 'python' ? 'python' : 'javascript';
  const codeContent = String(node.data.code_content ?? '');
  const inputs = ((node.data as Record<string, unknown>).inputs as Record<string, unknown>) ?? {};
  const nodeInput = { code_language: language, code_content: codeContent, inputs };

  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const res = await executeCode({
      language,
      code: codeContent,
      context: ctx.context,
      inputs,
    });
    const meta = codeExecMeta(res);
    if (!res.ok) {
      const err = new Error(`[${res.code}] ${res.message}`);
      (err as Error & { extra?: Record<string, unknown> }).extra = meta;
      throw err;
    }
    return { output: res.output, extra: meta };
  }, iteration);

  if (r.status === 'failed') {
    const prefix = iteration ? `第 ${iteration} 次迭代` : '执行';
    ctx.errors.push(`节点「${node.data.label || node.id}」${prefix}失败：${r.error}`);
    return 'stop';
  }
  setScopeValue(ctx, node.id, r.output);
  ctx.lastOutput = (r.output as Record<string, unknown>)?.output ?? r.output;
  return 'continue';
}

async function executeCodeNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<'continue' | 'stop'> {
  return runCodeNode(ctx, node);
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
  setScopeValue(ctx, node.id, out);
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
  setScopeValue(ctx, 'loop', {
    index: 0,
    iteration: 0,
    iteration0: -1,
  });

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
    setScopeValue(ctx, 'loop', {
      index: iteration,         // 第几次迭代，从 1 开始
      iteration: iteration,
      iteration0: iteration - 1, // 从 0 开始
    });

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
  if (shouldPersist()) {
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
  }

  ctx.nodeResults.push({
    nodeId: node.id,
    nodeType: node.type,
    status: loopStatus,
    input: nodeInput,
    output: finalOutput,
    error: loopError,
    durationMs,
  });

  setScopeValue(ctx, node.id, finalOutput);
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
    const modelAlias = String(node.data.model_alias || '').trim();
    if (!modelAlias) {
      throw new Error('LLM 节点未选择模型别名，请在配置面板中选择可用别名');
    }
    const model = modelAlias;

    // 流式调用 LLM，逐 token 发射事件（有图片附件时走多模态消息）
    const userContent = await buildLlmUserContent(ctx, node, renderedPrompt);
    const result = await chatCompletionStream(model, [{ role: 'user', content: userContent }] as never, { temperature, max_tokens: LLM_MAX_TOKENS, source: 'workflow', runId: ctx.runId } as never);
    let fullContent = '';
    let finishReason = '';
    let reasoningChars = 0;
    let promptTokens = 0, completionTokens = 0, totalTokens = 0;

    if (!result.success || !result.stream) {
      // 流式失败回退到非流式
      const fallback = await chatCompletion(model, [{ role: 'user', content: userContent }] as never, { temperature, max_tokens: LLM_MAX_TOKENS, source: 'workflow', runId: ctx.runId } as never);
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
              const reasoningDelta = data?.choices?.[0]?.delta?.reasoning_content;
              if (typeof reasoningDelta === 'string') reasoningChars += reasoningDelta.length;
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

    if (!fullContent.trim()) {
      throw new Error(
        reasoningChars > 0
          ? `模型只返回了思考内容（${reasoningChars} 字）而正文为空${finishReason === 'length' ? '，思考已占满输出上限' : ''}。请提高 LLM 节点输出上限或在模型侧关闭思考模式`
          : `模型返回空内容（finish_reason=${finishReason || 'unknown'}）`,
      );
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
  setScopeValue(ctx, node.id, r.output);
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
  setScopeValue(ctx, node.id, r.output);
  ctx.lastOutput = r.output;
  return 'continue';
}

async function executeCodeNodeInLoop(
  ctx: ExecContext,
  node: GraphNode,
  iteration: number,
): Promise<'continue' | 'stop'> {
  return runCodeNode(ctx, node, iteration);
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
  setScopeValue(ctx, node.id, out);
  return { status: 'success', takenBranch: String(out.taken_branch) };
}

// ========== Phase 5: Frame 链执行器（支持并行 / Join / 子图） ==========

type NodeTerminal = 'continue' | 'stop' | 'wait';

interface ChainResult {
  terminal: NodeTerminal;
  waitingNodeId?: string;
  error?: string;
  leafId?: string;
}

interface FrameParams {
  graph: GraphData;
  runId: string;
  workflowId: string;
  scope: RuntimeScope;
  counters: RunCounters;
  abortSignal: AbortSignal;
  containerId?: string;
  branchId?: string;
  subgraphInstanceId?: string;
  blackboard?: Blackboard;
  teamId?: string | null;
  rootRunId?: string;
  currentAgentId?: string | null;
  currentAgentName?: string | null;
  agentInstanceId?: string | null;
  callerNodeRunId?: string | null;
  actorUserId?: string | null;
  loadFileBytes?: FileByteLoader;
  parseFile?: FileParser;
}

// 构造一个 frame 执行上下文（context 为作用域链视图）
function createFrame(p: FrameParams): ExecContext {
  const nodeMap = new Map(p.graph.nodes.map((n) => [n.id, n]));
  // 未显式注入时回退到进程内注册表（保证定时/自动触发链路也能读写文件）
  const caps = getFileCapabilities();
  return {
    graph: p.graph,
    nodeMap,
    context: scopeView(p.scope),
    lastOutput: null,
    runId: p.runId,
    workflowId: p.workflowId,
    nodeResults: [],
    errors: [],
    scope: p.scope,
    containerId: p.containerId,
    branchId: p.branchId,
    abortSignal: p.abortSignal,
    counters: p.counters,
    subgraphInstanceId: p.subgraphInstanceId,
    blackboard: p.blackboard,
    teamId: p.teamId ?? null,
    rootRunId: p.rootRunId ?? p.runId,
    currentAgentId: p.currentAgentId ?? null,
    currentAgentName: p.currentAgentName ?? null,
    agentInstanceId: p.agentInstanceId ?? null,
    callerNodeRunId: p.callerNodeRunId ?? null,
    actorUserId: p.actorUserId ?? null,
    loadFileBytes: p.loadFileBytes ?? caps.loadFileBytes,
    parseFile: p.parseFile ?? caps.parseFile,
  };
}

// 从某节点开始沿出边线性推进，直到 stop / wait / 进入并行段 / 子图
async function runChain(
  p: FrameParams,
  startId: string,
): Promise<ChainResult> {
  const ctx = createFrame(p);
  const { nodeMap, graph } = ctx;
  let currentId: string | null = startId;
  let steps = 0;
  const MAX_STEPS = 2000;

  while (currentId && steps < MAX_STEPS) {
    steps++;
    if (p.abortSignal.aborted) {
      return { terminal: 'stop', error: '分支已被取消' };
    }
    const node = nodeMap.get(currentId);
    if (!node) break;
    if (node.data.disabled) {
      currentId = findNextNodeId(ctx, node.id);
      continue;
    }

    if (node.type === 'end') {
      await executeEndNode(ctx, node);
      return { terminal: 'stop' };
    }

    if (node.type === 'parallel') {
      const pr = await executeParallelRegion(ctx, node);
      if (pr.terminal === 'wait') return { terminal: 'wait', waitingNodeId: pr.waitingNodeId };
      if (pr.error) return { terminal: 'stop', error: pr.error };
      if (pr.nextId) {
        currentId = pr.nextId;
        continue;
      }
      return { terminal: 'stop' };
    }

    if (node.type === 'subgraph') {
      const sr = await executeSubgraphNode(ctx, node);
      if (sr === 'stop') return { terminal: 'stop', error: ctx.errors[ctx.errors.length - 1] };
      currentId = findNextNodeId(ctx, node.id);
      continue;
    }

    if (node.type === 'agent_call') {
      const sr = await executeAgentCallNode(ctx, node);
      if (sr === 'stop') return { terminal: 'stop', error: ctx.errors[ctx.errors.length - 1] };
      currentId = findNextNodeId(ctx, node.id);
      continue;
    }

    if (node.type === 'blackboard') {
      const sr = await executeBlackboardNode(ctx, node);
      if (sr === 'stop') return { terminal: 'stop', error: ctx.errors[ctx.errors.length - 1] };
      currentId = findNextNodeId(ctx, node.id);
      continue;
    }

    if (node.type === 'condition') {
      const condRes = await executeConditionNode(ctx, node);
      if (condRes.status === 'failed') {
        return { terminal: 'stop', error: ctx.errors[ctx.errors.length - 1] };
      }
      currentId = findNextNodeId(ctx, node.id, condRes.takenBranch);
      continue;
    }

    if (node.type === 'loop') {
      const r = await executeLoopNode(ctx, node);
      if (r === 'stop') return { terminal: 'stop', error: ctx.errors[ctx.errors.length - 1] };
      currentId = findNextNodeId(ctx, node.id, 'exit');
      continue;
    }

    if (node.type === 'human') {
      const r = await executeHumanNode(ctx, node);
      if (r === 'wait') return { terminal: 'wait', waitingNodeId: node.id };
      if (r === 'stop') return { terminal: 'stop', error: ctx.errors[ctx.errors.length - 1] };
      currentId = findNextNodeId(ctx, node.id);
      continue;
    }

    // 普通节点：llm / tool / code / skill / start
    const r = await dispatchSimpleNode(ctx, node);
    if (r === 'stop') return { terminal: 'stop', error: ctx.errors[ctx.errors.length - 1] };
    currentId = findNextNodeId(ctx, node.id);
  }

  if (steps >= MAX_STEPS) {
    return { terminal: 'stop', error: `执行步数超过上限 ${MAX_STEPS}` };
  }
  return { terminal: 'continue' };
}

// 普通节点分发（start 只在根链首节点使用）
async function dispatchSimpleNode(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  switch (node.type) {
    case 'llm':
      return executeLlmNode(ctx, node);
    case 'tool':
      return executeToolNode(ctx, node);
    case 'code':
      return executeCodeNode(ctx, node);
    case 'file_parse':
      return executeFileParseNode(ctx, node);
    case 'file_upload':
      return executeFileUploadNode(ctx, node);
    case 'mechanism_model':
      return executeMechanismNode(ctx, node);
    case 'hybrid_model':
      return executeMechanismNode(ctx, node);
    case 'skill':
      return executeSkillNodeScoped(ctx, node);
    case 'start':
      return executeStartNodeScoped(ctx, node);
    default:
      return 'continue';
  }
}

// Start 节点（作用域版）：写入当前作用域
async function executeStartNodeScoped(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  // 触发输入已在根作用域以 sys / 平铺形式准备，这里做命名空间记录
  const output: Record<string, unknown> = {};
  const vars = node.data.input_vars || [];
  for (const v of vars) {
    const cur = (ctx.context[v.name] ?? (ctx.context.sys as Record<string, unknown>)?.[v.name]);
    if (cur !== undefined) output[v.name] = cur;
    else if (v.default_value !== undefined) output[v.name] = v.default_value;
    else output[v.name] = '';
  }
  setScopeValue(ctx, node.id, output);
  ctx.lastOutput = output;
  for (const [k, v] of Object.entries(output)) setScopeValue(ctx, k, v);
  return 'continue';
}

// Skill 节点（作用域版，桩实现）
async function executeSkillNodeScoped(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  const r = await runAndRecord(ctx, node, { skill_id: node.data.skill_id }, async () => {
    return { output: { skill_id: node.data.skill_id || null, loaded: true } };
  });
  if (r.status === 'failed') {
    ctx.errors.push(`节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  setScopeValue(ctx, node.id, r.output);
  return 'continue';
}

// ====== Parallel / Join 区域执行 ======

interface ParallelResult {
  terminal: NodeTerminal;
  nextId?: string;
  waitingNodeId?: string;
  error?: string;
}

function getBranchSpecs(ctx: ExecContext, parallelId: string): BranchSpec[] {
  const node = ctx.nodeMap.get(parallelId);
  const fromData = (node?.data.branches as BranchSpec[] | undefined) || [];
  if (fromData.length > 0) {
    return fromData
      .filter((s) => ctx.nodeMap.has(s.headId))
      .map((s, i) => ({ ...s, index: s.index ?? i }));
  }
  // 兼容：未配置 branches 时，从 parallel 的出边推导
  const edges = ctx.graph.edges.filter((e) => e.source === parallelId && e.sourceHandle !== '__join__');
  const specs: BranchSpec[] = [];
  edges.forEach((e, i) => {
    const id = e.sourceHandle || `branch_${i + 1}`;
    if (!ctx.nodeMap.has(e.target)) return;
    specs.push({ id, index: i, headId: e.target });
  });
  return specs;
}

function getJoinId(ctx: ExecContext, parallelId: string): string | null {
  const node = ctx.nodeMap.get(parallelId);
  // 1. data.join_for 显式绑定
  const joinFor = node?.data.join_for as string | undefined;
  if (joinFor && ctx.nodeMap.has(joinFor)) return joinFor;
  // 2. __join__ 出边
  const joinEdge = ctx.graph.edges.find(
    (e) => e.source === parallelId && e.sourceHandle === '__join__',
  );
  if (joinEdge && ctx.nodeMap.has(joinEdge.target)) return joinEdge.target;
  // 3. 约定同名 join 节点
  const byId = ctx.nodeMap.get(`${parallelId}__join`);
  return byId ? byId.id : null;
}

async function executeParallelRegion(
  ctx: ExecContext,
  parallelNode: GraphNode,
): Promise<ParallelResult> {
  const pStart = Date.now();
  const specs = getBranchSpecs(ctx, parallelNode.id);
  if (specs.length === 0) {
    const noBranchMsg = `Parallel 节点「${parallelNode.data.label || parallelNode.id}」没有任何分支`;
    ctx.errors.push(noBranchMsg);
    return { terminal: 'stop', error: noBranchMsg };
  }
  const joinId = getJoinId(ctx, parallelNode.id);
  if (!joinId) {
    const noJoinMsg = `Parallel 节点「${parallelNode.data.label || parallelNode.id}」未找到对应 Join 节点`;
    ctx.errors.push(noJoinMsg);
    return { terminal: 'stop', error: noJoinMsg };
  }
  const joinNode = ctx.nodeMap.get(joinId)!;
  if (ctx.counters) {
    ctx.counters.parallel += 1;
    ctx.counters.branches += specs.length;
  }

  // parallel 节点 node_run（running → 完成时补齐）
  emitWorkflowEvent({
    type: 'node_started',
    run_id: ctx.runId,
    node_id: parallelNode.id,
    node_type: 'parallel',
    node_label: parallelNode.data.label || parallelNode.id,
    scope_path: ctx.scope ? scopePath(ctx.scope) : null,
  });

  // 汇聚/并发策略：兼容 join_policy / concurrency_policy / wait_type 多套字段，统一归一
  //  - wait_all / wait_n → 等待全部（wait_n 近似等待全部）
  //  - wait_first / wait_any → 等待首个【成功】分支
  //  - race → 等待首个【落定】(成功或失败都算)
  const rawPolicy: string =
    (joinNode.data.join_policy as string) ||
    (joinNode.data.wait_type as string) ||
    (parallelNode.data.concurrency_policy as string) ||
    'wait_all';
  const waitType: 'wait_all' | 'wait_any' | 'race' =
    rawPolicy === 'race'
      ? 'race'
      : rawPolicy === 'wait_first' || rawPolicy === 'wait_any'
        ? 'wait_any'
        : 'wait_all';
  const minCount = Math.max(1, Number(joinNode.data.min_count) || specs.length);
  // 多分支失败策略：优先读 parallel 的 error_policy，兼容 join 的 on_multiple_errors
  // 只有 fail_run/fail_fast 才因分支失败使整个 run failed；ignore/partial 继续
  const rawErr =
    (parallelNode.data.error_policy as string) ||
    (joinNode.data.on_multiple_errors as string) ||
    'fail_run';
  const onMultiErr: 'fail_run' | 'ignore' | 'partial' =
    rawErr === 'none' || rawErr === 'ignore' || rawErr === 'continue' ? 'ignore' : rawErr === 'partial' ? 'partial' : 'fail_run';

  // 每个分支独立 scope（parent = 当前 scope）+ 独立 AbortController
  const branchOutcomes = new Map<
    string,
    {
      status: 'success' | 'failed' | 'cancelled';
      output?: unknown;
      error?: string;
      durationMs: number;
      leafNodeId?: string;
    }
  >();
  const controllers = new Map<string, AbortController>();

  const runOneBranch = async (spec: BranchSpec) => {
    const childScope = createChildScope(ctx.scope!, 'branch', parallelNode.id, spec.id);
    const ac = new AbortController();
    controllers.set(spec.id, ac);
    const bStart = Date.now();
    const branchRunId = genId('brun');

    await queryDb(
      `INSERT INTO workflow_branch_runs (id, run_id, parallel_id, branch_id, scope_path, status, branch_index, started_at)
       VALUES ($1, $2, $3, $4, $5, 'running', $6, $7)`,
      [
        branchRunId,
        ctx.runId,
        parallelNode.id,
        spec.id,
        scopePath(childScope),
        spec.index,
        new Date(bStart),
      ],
    );

    const frameP: FrameParams = {
      graph: ctx.graph,
      runId: ctx.runId,
      workflowId: ctx.workflowId,
      scope: childScope,
      counters: ctx.counters!,
      abortSignal: ac.signal,
      containerId: parallelNode.id,
      branchId: spec.id,
      blackboard: ctx.blackboard,
      teamId: ctx.teamId,
      rootRunId: ctx.rootRunId ?? ctx.runId,
      currentAgentId: ctx.currentAgentId,
      currentAgentName: ctx.currentAgentName,
      agentInstanceId: ctx.agentInstanceId,
      callerNodeRunId: ctx.callerNodeRunId,
      actorUserId: ctx.actorUserId ?? null,
      loadFileBytes: ctx.loadFileBytes,
      parseFile: ctx.parseFile,
    };

    const cr = await runChain(frameP, spec.headId);
    const durationMs = Date.now() - bStart;
    let status: 'success' | 'failed' | 'cancelled';
    let output: unknown;
    let error: string | undefined;
    let leafNodeId: string | undefined;

    if (ac.signal.aborted) {
      status = 'cancelled';
      output = null;
    } else if (cr.terminal === 'wait') {
      status = 'success';
    } else if (cr.error) {
      status = 'failed';
      error = cr.error;
      output = null;
    } else {
      status = 'success';
    }

    // 取分支末端节点的真实输出对象（从分支作用域自身读取，不污染父作用域）
    if (status === 'success') {
      const leafId = findLeafNodeId(ctx.graph, spec.headId);
      const leafOutput = readOwnNodeOutput(childScope, leafId);
      output = leafOutput !== undefined ? leafOutput : null;
      leafNodeId = leafId;
    }

    branchOutcomes.set(spec.id, { status, output, error, durationMs, leafNodeId });

    await queryDb(
      `UPDATE workflow_branch_runs SET status = $1, finished_at = $2, duration_ms = $3, output = $4::jsonb, error = $5 WHERE id = $6`,
      [
        status,
        new Date(),
        durationMs,
        output !== undefined ? JSON.stringify(output) : null,
        error || null,
        branchRunId,
      ],
    );

    return { id: spec.id, status };
  };

  if (waitType === 'wait_all') {
    const results = await Promise.all(specs.map((s) => runOneBranch(s)));
    const failed = results.filter((r) => r.status === 'failed');
    const succeeded = results.filter((r) => r.status === 'success');

    const joinOutput = buildJoinOutput(
      specs,
      branchOutcomes,
      waitType,
      succeeded.map((r) => r.id),
    );

    const joinFail =
      failed.length > 0 && onMultiErr === 'fail_run'
        ? failed.map((f) => `分支「${f.id}」失败`).join('；')
        : undefined;

    await finalizeParallelNodes(
      ctx,
      parallelNode,
      joinNode,
      pStart,
      joinOutput,
      joinFail,
    );

    if (joinFail) {
      ctx.errors.push(joinFail);
      return { terminal: 'stop', error: joinFail };
    }
    return { nextId: findNextNodeId(ctx, joinNode.id) ?? undefined, terminal: 'continue' };
  }

  // wait_any / race：首个成功 / 首个落定即收敛，其余取消
  return new Promise<ParallelResult>((resolve) => {
    let settled = false;
    const pending = new Set<string>(specs.map((s) => s.id));
    const errors: string[] = [];

    const settleNow = async (triggerId: string, kind: 'success' | 'failure') => {
      if (settled) return;
      settled = true;
      // 取消其余
      for (const [bid, ac] of controllers) {
        if (bid !== triggerId) ac.abort();
      }
      // 等待所有分支 promise 真正结束（取消状态落库）
      await Promise.all(branchPromises);
      const succeeded = Array.from(branchOutcomes.entries())
        .filter(([, v]) => v.status === 'success')
        .map(([k]) => k);
      const joinOutput = buildJoinOutput(specs, branchOutcomes, waitType, succeeded, triggerId);
      const joinFail =
        kind === 'failure'
          ? waitType === 'race'
            ? `分支「${triggerId}」最先失败，触发 race 失败`
            : `汇聚策略 wait_first/wait_any 下所有分支均失败，首个失败分支「${triggerId}」`
          : undefined;

      await finalizeParallelNodes(ctx, parallelNode, joinNode, pStart, joinOutput, joinFail);
      if (joinFail) {
        ctx.errors.push(joinFail);
        resolve({ terminal: 'stop', error: joinFail });
        return;
      }
      const nextId = findNextNodeId(ctx, joinNode.id);
      resolve({ nextId: nextId ?? undefined, terminal: 'continue' });
    };

    const branchPromises = specs.map((spec) =>
      runOneBranch(spec)
        .then((r) => {
          pending.delete(r.id);
          if (settled) return;
          if (waitType === 'race') {
            void settleNow(r.id, r.status === 'failed' ? 'failure' : 'success');
            return;
          }
          // wait_any：首个成功触发；全部失败则失败
          if (r.status === 'success') {
            void settleNow(r.id, 'success');
          } else if (pending.size === 0) {
            void settleNow(r.id, 'failure');
          }
        })
        .catch(() => {
          pending.delete(spec.id);
          errors.push(spec.id);
          if (!settled && pending.size === 0) void settleNow(spec.id, 'failure');
        }),
    );
  });
}

// 找到分支链在汇入 join 前的末端节点 id（沿单出边直到无后继 / 抵达 parallel 或 join）
function findLeafNodeId(graph: GraphData, headId: string): string {
  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  let cur = headId;
  let guard = 0;
  const joinIds = new Set(
    graph.nodes.filter((n) => n.type === 'join' || n.type === 'parallel').map((n) => n.id),
  );
  while (guard < 500) {
    guard++;
    const out = graph.edges.filter((e) => e.source === cur);
    const nextEdge = out.find((e) => !joinIds.has(e.target)) ?? out[0];
    if (!nextEdge || joinIds.has(nextEdge.target)) break;
    cur = nextEdge.target;
    if (!nodeMap.has(cur)) break;
  }
  return cur;
}

// 从作用域自身（不含父链）读取某节点命名空间的真实输出
function readOwnNodeOutput(scope: RuntimeScope, nodeId: string): unknown {
  return Object.prototype.hasOwnProperty.call(scope.vars, nodeId) ? scope.vars[nodeId] : undefined;
}

function buildJoinOutput(
  specs: BranchSpec[],
  outcomes: Map<
    string,
    { status: string; output?: unknown; error?: string; durationMs: number; leafNodeId?: string }
  >,
  waitType: string,
  succeeded: string[],
  trigger?: string,
): Record<string, unknown> {
  const branches: Record<string, unknown> = {};
  for (const s of specs) {
    const o = outcomes.get(s.id);
    branches[s.id] = o
      ? {
          status: o.status,
          output: o.output,
          error: o.error,
          duration_ms: o.durationMs,
          leaf_node_id: o.leafNodeId ?? null,
        }
      : { status: 'cancelled' };
  }
  return {
    wait_type: waitType,
    branch_count: specs.length,
    success_count: succeeded.length,
    trigger_branch: trigger ?? null,
    branches,
  };
}

async function finalizeParallelNodes(
  ctx: ExecContext,
  parallelNode: GraphNode,
  joinNode: GraphNode,
  pStart: number,
  joinOutput: Record<string, unknown>,
  joinFail?: string,
): Promise<void> {
  const finishedAt = new Date();
  const durationMs = Date.now() - pStart;

  // parallel 节点落库
  if (shouldPersist()) {
    await queryDb(
      `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms, scope_path, container_id, subgraph_depth)
     VALUES ($1,$2,$3,'parallel',$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13)`,
      [
        genId('nrun'),
        ctx.runId,
        parallelNode.id,
        joinFail ? 'failed' : 'success',
        JSON.stringify({ branches: Object.keys(joinOutput.branches || {}) }),
        JSON.stringify(joinOutput),
        joinFail || null,
        new Date(pStart),
        finishedAt,
        durationMs,
        ctx.scope ? scopePath(ctx.scope) : null,
        ctx.containerId ?? null,
        ctx.scope ? ctx.scope.depth : 0,
      ],
    );

    // join 节点落库
    await queryDb(
      `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms, scope_path, container_id, subgraph_depth)
     VALUES ($1,$2,$3,'join',$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13)`,
      [
        genId('nrun'),
        ctx.runId,
        joinNode.id,
        joinFail ? 'failed' : 'success',
        JSON.stringify({ wait_type: joinNode.data.wait_type }),
        JSON.stringify(joinOutput),
        joinFail || null,
        new Date(pStart),
        finishedAt,
        durationMs,
        ctx.scope ? scopePath(ctx.scope) : null,
        ctx.containerId ?? null,
        ctx.scope ? ctx.scope.depth : 0,
      ],
    );
  }

  setScopeValue(ctx, joinNode.id, joinOutput);
  ctx.lastOutput = joinOutput;

  const evType = joinFail ? 'node_failed' : 'node_completed';
  emitWorkflowEvent({
    type: evType,
    run_id: ctx.runId,
    node_id: parallelNode.id,
    node_type: 'parallel',
    output: joinOutput,
    error: joinFail || '',
    duration_ms: durationMs,
  });
  emitWorkflowEvent({
    type: evType,
    run_id: ctx.runId,
    node_id: joinNode.id,
    node_type: 'join',
    output: joinOutput,
    error: joinFail || '',
    duration_ms: durationMs,
  });
}

// ====== Subgraph 子图节点 ======

const MAX_SUBGRAPH_DEPTH = 8;

async function executeSubgraphNode(
  ctx: ExecContext,
  node: GraphNode,
): Promise<NodeTerminal> {
  const sStart = Date.now();
  if (ctx.counters) ctx.counters.subgraph += 1;
  const depth = ctx.scope ? ctx.scope.depth : 0;

  const mode: 'reference' | 'inline' = node.data.subgraph_mode === 'inline' ? 'inline' : 'reference';
  const inputMapping: Record<string, string> =
    (node.data.input_mapping as Record<string, string>) || {};
  const outputMapping: Record<string, string> =
    (node.data.output_mapping as Record<string, string>) || {};

  // 准备子图输入
  const subInput: Record<string, unknown> = {};
  for (const [k, tpl] of Object.entries(inputMapping)) {
    subInput[k] = typeof tpl === 'string' ? evaluateExpr(tpl, ctx.context) : tpl;
  }

  let subGraph: GraphData | null = null;
  let subWorkflowId = '';

  if (mode === 'reference') {
    const refId = node.data.sub_workflow_id ?? node.data.subgraph_id;
    if (!refId) {
      ctx.errors.push(`Subgraph 节点「${node.data.label || node.id}」未配置引用工作流`);
      return 'stop';
    }
    const res = await queryDb('SELECT id, graph_json FROM workflows WHERE id = $1', [refId]);
    if (res.rows.length === 0) {
      ctx.errors.push(`Subgraph 引用的工作流不存在：${refId}`);
      return 'stop';
    }
    const row = res.rows[0] as Record<string, unknown>;
    subGraph = row.graph_json as GraphData;
    subWorkflowId = row.id as string;
  } else {
    const inlineNodes = (node.data.subgraph_nodes as GraphNode[]) || [];
    const inlineEdges = (node.data.subgraph_edges as GraphEdge[]) || [];
    if (inlineNodes.length === 0) {
      ctx.errors.push(`Subgraph 节点「${node.data.label || node.id}」内联图为空`);
      return 'stop';
    }
    subGraph = { nodes: inlineNodes, edges: inlineEdges };
    subWorkflowId = '__inline__';
  }

  // 嵌套深度 / 环检测
  if (depth + 1 > MAX_SUBGRAPH_DEPTH) {
    ctx.errors.push(`子图嵌套超过最大深度 ${MAX_SUBGRAPH_DEPTH}（疑似递归环）`);
    return 'stop';
  }
  if (mode === 'reference') {
    const ancestors = collectAncestorWorkflowIds(ctx);
    if (ancestors.has(subWorkflowId)) {
      ctx.errors.push(`检测到子图递归环：${Array.from(ancestors).join(' -> ')} -> ${subWorkflowId}`);
      return 'stop';
    }
  }

  // 子图校验
  const subErrors = validateGraph(subGraph);
  if (subErrors.length > 0) {
    ctx.errors.push(`子图校验失败：${subErrors.join('；')}`);
    return 'stop';
  }

  emitWorkflowEvent({
    type: 'node_started',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: 'subgraph',
    node_label: node.data.label || node.id,
    scope_path: ctx.scope ? scopePath(ctx.scope) : null,
  });

  // 子图实例 id：作为本次子图调用的稳定标识（相当于内部 child_run_id）
  const subgraphInstanceId = genId('sgrun');

  // 子图 scope（parent = 当前 scope，实现 lexical 外层读取）
  const childScope = createChildScope(ctx.scope!, 'subgraph', node.id);
  // 记录子工作流 id，供递归环检测
  childScope.vars.__workflow_id__ = subWorkflowId;
  // 注入子图输入
  for (const [k, v] of Object.entries(subInput)) childScope.vars[k] = v;
  const parentSys = ctx.scope ? (scopeView(ctx.scope).sys as object | undefined) : undefined;
  childScope.vars.sys = { ...(parentSys || {}), input: subInput };
  childScope.vars.parent = ctx.scope ? scopeView(ctx.scope) : {}; // {{parent.x}} 显式访问外层

  const subStartNode = subGraph.nodes.find((n) => n.type === 'start');
  const frameP: FrameParams = {
    graph: subGraph,
    runId: ctx.runId,
    workflowId: subWorkflowId,
    scope: childScope,
    counters: ctx.counters!,
    abortSignal: ctx.abortSignal!,
    containerId: node.id,
    subgraphInstanceId,
    blackboard: ctx.blackboard,
    teamId: ctx.teamId,
    rootRunId: ctx.rootRunId ?? ctx.runId,
    currentAgentId: ctx.currentAgentId,
    currentAgentName: ctx.currentAgentName,
    agentInstanceId: ctx.agentInstanceId,
    callerNodeRunId: ctx.callerNodeRunId,
    actorUserId: ctx.actorUserId ?? null,
  };

  const cr = await runChain(frameP, subStartNode ? subStartNode.id : subGraph.nodes[0].id);
  const durationMs = Date.now() - sStart;
  const finishedAt = new Date();

  if (cr.error) {
    await recordSubgraphRun(ctx, node, subInput, null, cr.error, sStart, finishedAt, durationMs, subWorkflowId, subgraphInstanceId);
    ctx.errors.push(`Subgraph「${node.data.label || node.id}」执行失败：${cr.error}`);
    return 'stop';
  }

  // 输出映射：缺省回传子图 lastOutput
  const subFinal = childScope.vars.__finalOutput__ ?? readScopeFinal(childScope);
  const mapped: Record<string, unknown> = {};
  if (Object.keys(outputMapping).length > 0) {
    for (const [k, path] of Object.entries(outputMapping)) {
      mapped[k] = resolveVarPathInScope(path, childScope);
    }
  } else {
    mapped.output = subFinal;
  }

  await recordSubgraphRun(ctx, node, subInput, mapped, undefined, sStart, finishedAt, durationMs, subWorkflowId, subgraphInstanceId);
  setScopeValue(ctx, node.id, mapped);
  ctx.lastOutput = mapped;
  return 'continue';
}

// 收集当前调用栈上所有已引用的子工作流 id（用于递归环检测）
function collectAncestorWorkflowIds(ctx: ExecContext): Set<string> {
  const ids = new Set<string>();
  let s: RuntimeScope | undefined = ctx.scope;
  while (s) {
    if (s.kind === 'subgraph') {
      const wid = s.vars.__workflow_id__;
      if (typeof wid === 'string' && wid !== '__inline__') ids.add(wid);
    }
    s = s.parent ?? undefined;
  }
  return ids;
}

function readScopeFinal(scope: RuntimeScope): unknown {
  return scope.vars.__finalOutput__ ?? null;
}

function resolveVarPathInScope(path: string, scope: RuntimeScope): unknown {
  const clean = path.replace(/^\{\{\s*/, '').replace(/\s*\}\}$/, '').trim();
  if (clean.startsWith('parent.')) {
    return resolveVarPath(clean.slice('parent.'.length), (scope.parent ? scopeView(scope.parent) : {}));
  }
  return resolveVarPath(clean, scopeView(scope));
}

// ====== Phase 5 批次2: Blackboard 节点 ======

async function executeBlackboardNode(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  const action = String(node.data.action || 'set') as BlackboardOpName;
  const keyTpl = String(node.data.blackboard_key ?? '').trim();
  if (!keyTpl) {
    ctx.errors.push(`Blackboard 节点「${node.data.label || node.id}」缺少 key`);
    return 'stop';
  }
  const bb = ctx.blackboard;
  if (!bb) {
    ctx.errors.push(`Blackboard 节点「${node.data.label || node.id}」运行时黑板未初始化`);
    return 'stop';
  }
  if (ctx.counters) ctx.counters.blackboardOps += 1;

  const key = String(
    keyTpl.startsWith('{{') ? renderTemplate(keyTpl, ctx.context) : keyTpl,
  );

  const nodeInput = {
    action,
    key,
    value: node.data.value_expr,
    default: node.data.default_value,
  };

  const r = await runAndRecord(ctx, node, nodeInput, async () => {
    const byNode = node.id;
    const byAgent = ctx.currentAgentId ?? undefined;
    let result: unknown;
    switch (action) {
      case 'set':
        result = await bb.set(key, evaluateExprOrConst(node.data.value_expr, ctx.context), byNode, byAgent);
        break;
      case 'append':
        result = await bb.append(key, evaluateExprOrConst(node.data.value_expr, ctx.context), byNode, byAgent);
        break;
      case 'merge':
        result = await bb.merge(key, evaluateExprOrConst(node.data.value_expr, ctx.context), byNode, byAgent);
        break;
      case 'remove':
        result = await bb.remove(key, byNode, byAgent);
        break;
      case 'get':
      default:
        result = await bb.get(key, evaluateExprOrConst(node.data.default_value ?? null, ctx.context), byNode, byAgent);
        break;
    }
    return { output: { key, action, value: result } };
  });

  if (r.status === 'failed') {
    ctx.errors.push(`Blackboard 节点「${node.data.label || node.id}」执行失败：${r.error}`);
    return 'stop';
  }
  const out = r.output as { key: string; value: unknown };
  setScopeValue(ctx, node.id, out.value);
  ctx.lastOutput = out.value;
  await recordAudit({
      action: AUDIT.BLACKBOARD_OP,
      actor: ctx.actorUserId ? { id: ctx.actorUserId } : null,
      resourceType: 'blackboard',
      resourceId: key,
      result: 'success',
      detail: {
        op: action,
        key,
        by_node: node.id,
        by_agent: ctx.currentAgentId ?? null,
        team_id: ctx.teamId ?? null,
        root_run_id: ctx.rootRunId ?? ctx.runId,
      },
    }).catch(() => undefined);
  return 'continue';
}

// 值表达式：纯 {{x}} 取原值，混合模板渲染字符串，非字符串/无模板原样返回（支持常量对象）
function evaluateExprOrConst(v: unknown, context: Record<string, unknown>): unknown {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  if (trimmed.startsWith('{{') && trimmed.endsWith('}}') && /^\{\{[\s\S]*\}\}$/.test(trimmed)) {
    return evaluateExpr(trimmed, context);
  }
  if (v.includes('{{')) return renderTemplate(v, context);
  // 字面量：若为 JSON 对象/数组字面量则解析为结构化值（供 merge/set/append 使用）
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return v;
    }
  }
  return v;
}

// ====== Phase 5 批次2: Agent Call 节点（内部调用另一个 Agent，不走 HTTP/Bearer） ======

/** 未绑定工作流的智能体：直接按提示词调用模型，结果装入 { output } 供输出映射使用 */
async function executePromptAgentCall(
  ctx: ExecContext,
  node: GraphNode,
  agentRow: {
    id: string;
    name: string;
    config: Record<string, unknown>;
  },
  agentInput: Record<string, unknown>,
  sStart: number,
): Promise<NodeTerminal> {
  const cfg = (agentRow.config || {}) as { prompt?: string; model?: string };
  const systemPrompt = typeof cfg.prompt === 'string' ? cfg.prompt.trim() : '';
  const sysQuery =
    ctx.context.sys && typeof (ctx.context.sys as Record<string, unknown>).query === 'string'
      ? String((ctx.context.sys as Record<string, unknown>).query)
      : '';
  const query =
    typeof agentInput.query === 'string' && agentInput.query.trim()
      ? agentInput.query
      : sysQuery || JSON.stringify(agentInput);

  const modelAlias = String(node.data.model_alias || cfg.model || '').trim();
  const resolved = modelAlias ? { model: modelAlias } : await resolveDefaultModelName();
  const modelName = resolved.model || '';

  const nodeRunId = genId('nrun');
  if (shouldPersist()) {
    await queryDb(
      `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, scope_path, container_id, agent_id, agent_name, agent_instance_id)
     VALUES ($1,$2,$3,'agent_call','running',$4::jsonb,NULL,NULL,$5,$6,$7,$8,$9,$10)`,
      [
        nodeRunId,
        ctx.runId,
        node.id,
        JSON.stringify({ agent_id: agentRow.id, agent_name: agentRow.name, input: agentInput, mode: 'prompt' }),
        new Date(sStart),
        ctx.scope ? scopePath(ctx.scope) : null,
        ctx.containerId ?? null,
        agentRow.id,
        agentRow.name,
        null,
      ],
    );
  }

  let content = '';
  let failMsg = '';
  if (!modelName) {
    failMsg = '没有可用的模型，请先在模型管理中启用一个模型';
  } else {
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: query });
    const r = await chatCompletion(modelName, messages, {
      temperature: 0.7,
      source: 'workflow',
      runId: ctx.runId,
      agentId: agentRow.id,
      userId: ctx.actorUserId ?? undefined,
    });
    if (!r.success || !r.data) {
      failMsg = r.error?.message || '模型调用失败';
    } else {
      content = r.data.content || '';
      if (!content.trim()) failMsg = '模型返回空内容';
    }
  }

  const durationMs = Date.now() - sStart;
  const finishedAt = new Date();
  const strategy = String(node.data.error_strategy || 'abort') as 'abort' | 'fallback';

  if (failMsg) {
    if (shouldPersist()) {
      await queryDb(
        `UPDATE workflow_node_runs SET status='failed', error=$1, finished_at=$2, duration_ms=$3 WHERE id=$4`,
        [`Agent「${agentRow.name}」执行失败：${failMsg}`, finishedAt, durationMs, nodeRunId],
      );
    }
    emitWorkflowEvent({
      type: 'node_failed',
      run_id: ctx.runId,
      node_id: node.id,
      node_type: 'agent_call',
      error: failMsg,
      duration_ms: durationMs,
    });
    if (strategy === 'fallback') {
      const fb = evaluateExprOrConst(node.data.agent_fallback_value, ctx.context);
      setScopeValue(ctx, node.id, fb);
      ctx.lastOutput = fb;
      return 'continue';
    }
    ctx.errors.push(`Agent Call「${node.data.label || node.id}」调用 Agent「${agentRow.name}」失败：${failMsg}`);
    await recordAudit({
      action: AUDIT.AGENT_CALL,
      actor: ctx.actorUserId ? { id: ctx.actorUserId } : null,
      resourceType: 'agent',
      resourceId: agentRow.id,
      result: 'failure',
      errorMsg: failMsg,
      detail: { node_id: node.id, agent_name: agentRow.name, mode: 'prompt', team_id: ctx.teamId ?? null, root_run_id: ctx.rootRunId ?? ctx.runId },
    }).catch(() => undefined);
    return 'stop';
  }

  // 纯提示词智能体的终态统一为 { output: 文本 }，与工作流智能体保持同一映射约定
  const agentFinal: Record<string, unknown> = { output: content };
  const outputMapping = (node.data.output_mapping as Record<string, unknown>) || {};
  const mapped: Record<string, unknown> = {};
  const mappingView: Record<string, unknown> = {
    ...agentInput,
    sys: { query },
    __finalOutput__: agentFinal,
  };
  if (Object.keys(outputMapping).length > 0) {
    for (const [k, tpl] of Object.entries(outputMapping)) {
      mapped[k] = evaluateExprOrConst(tpl, mappingView);
    }
  } else {
    mapped.output = agentFinal;
  }

  if (shouldPersist()) {
    await queryDb(
      `UPDATE workflow_node_runs SET status='success', output=$1::jsonb, finished_at=$2, duration_ms=$3 WHERE id=$4`,
      [JSON.stringify({ agent_id: agentRow.id, agent_name: agentRow.name, result: mapped, model: modelName, mode: 'prompt' }), finishedAt, durationMs, nodeRunId],
    );
  }
  emitWorkflowEvent({
    type: 'node_completed',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: 'agent_call',
    output: mapped,
    duration_ms: durationMs,
  });
  setScopeValue(ctx, node.id, mapped);
  ctx.lastOutput = mapped;
  await recordAudit({
    action: AUDIT.AGENT_CALL,
    actor: ctx.actorUserId ? { id: ctx.actorUserId } : null,
    resourceType: 'agent',
    resourceId: agentRow.id,
    result: 'success',
    detail: { node_id: node.id, agent_name: agentRow.name, mode: 'prompt', model: modelName, team_id: ctx.teamId ?? null, root_run_id: ctx.rootRunId ?? ctx.runId, duration_ms: durationMs },
  }).catch(() => undefined);
  return 'continue';
}

async function executeAgentCallNode(ctx: ExecContext, node: GraphNode): Promise<NodeTerminal> {
  const sStart = Date.now();
  if (ctx.counters) ctx.counters.agentCall += 1;
  const agentId = String(node.data.agent_id || '').trim();
  if (!agentId) {
    ctx.errors.push(`Agent Call 节点「${node.data.label || node.id}」未配置 agent_id`);
    return 'stop';
  }

  emitWorkflowEvent({
    type: 'node_started',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: 'agent_call',
    node_label: node.data.label || node.id,
    scope_path: ctx.scope ? scopePath(ctx.scope) : null,
  });

  // 解析被调 Agent
  const agentRes = await queryDb(
    'SELECT id, name, status, workflow_id, published_version, config FROM public.agents WHERE id = $1',
    [agentId],
  );
  if (agentRes.rows.length === 0) {
    const msg = `Agent Call 节点「${node.data.label || node.id}」引用的 Agent 不存在：${agentId}`;
    ctx.errors.push(msg);
    emitWorkflowEvent({ type: 'node_failed', run_id: ctx.runId, node_id: node.id, node_type: 'agent_call', error: msg });
    return 'stop';
  }
  const agentRow = agentRes.rows[0] as {
    id: string; name: string; status: string; workflow_id: string | null;
    published_version: number | null; config: Record<string, unknown>;
  };

  // 入参映射（工作流 / 纯提示词智能体共用）
  const inputMapping = (node.data.input_mapping as Record<string, unknown>) || {};
  const agentInput: Record<string, unknown> = {};
  for (const [k, tpl] of Object.entries(inputMapping)) {
    agentInput[k] = evaluateExprOrConst(tpl, ctx.context);
  }

  // 未绑定工作流的智能体：直接按提示词调用模型
  const agentWorkflowId = String(agentRow.workflow_id || '').trim();
  if (!agentWorkflowId) {
    return executePromptAgentCall(ctx, node, agentRow, agentInput, sStart);
  }

  // 内部调用允许 draft/published/unpublished（与外部 Bearer 仅 published 区分）
  const { graph: agentGraph } = await resolveAgentGraph({
    workflow_id: agentWorkflowId,
    published_version: agentRow.published_version,
  });
  if (!agentGraph) {
    const msg = `Agent「${agentRow.name}」绑定的工作流图缺失`;
    ctx.errors.push(msg);
    emitWorkflowEvent({ type: 'node_failed', run_id: ctx.runId, node_id: node.id, node_type: 'agent_call', error: msg });
    return 'stop';
  }

  // 调用方与被调方作用域隔离：新建独立子作用域（不继承外层 vars，只显式传 parent/blackboard/sys）
  const shareBb = node.data.share_blackboard !== false;
  const bb = shareBb ? ctx.blackboard : new Blackboard(genId('run'), ctx.teamId, false);
  const agentInstanceId = genId('agrun');

  const agentScope: RuntimeScope = {
    vars: {},
    parent: null, // 隔离：词法上读不到调用方节点变量
    kind: 'subgraph',
    ownerId: node.id,
    depth: (ctx.scope ? ctx.scope.depth : 0) + 1,
    path: [...(ctx.scope ? ctx.scope.path : []), `agent:${node.id}/${agentId}`],
  };
  // sys.query / 平铺入参
  agentScope.vars.sys = { query: agentInput.query ?? '', input: agentInput, ...agentInput };
  for (const [k, v] of Object.entries(agentInput)) {
    if (k !== 'sys') agentScope.vars[k] = v;
  }

  // agent_call 节点本身先落一条 node_run，作为内部节点的 caller_node_run_id
  const callerNodeRunId = genId('nrun');
  if (shouldPersist()) {
    await queryDb(
      `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, scope_path, container_id, subgraph_depth, agent_id, agent_name, agent_instance_id)
     VALUES ($1,$2,$3,'agent_call','running',$4::jsonb,NULL,NULL,$5,$6,$7,$8,$9,$10,$11)`,
      [
        callerNodeRunId,
        ctx.runId,
        node.id,
        JSON.stringify({ agent_id: agentId, agent_name: agentRow.name, input: agentInput, share_blackboard: shareBb }),
        new Date(sStart),
        ctx.scope ? scopePath(ctx.scope) : null,
        ctx.containerId ?? null,
        agentScope.depth,
        agentId,
        agentRow.name,
        agentInstanceId,
      ],
    );
  }

  const frameP: FrameParams = {
    graph: agentGraph,
    runId: ctx.runId, // 复用同一顶层 run（事件/黑板/node_runs 同域）
    workflowId: agentWorkflowId,
    scope: agentScope,
    counters: ctx.counters!,
    abortSignal: ctx.abortSignal!,
    containerId: node.id,
    blackboard: bb,
    teamId: ctx.teamId,
    rootRunId: ctx.rootRunId ?? ctx.runId,
    currentAgentId: agentId,
    currentAgentName: agentRow.name,
    agentInstanceId,
    callerNodeRunId,
    actorUserId: ctx.actorUserId ?? null,
  };

  const agentStartNode = agentGraph.nodes.find((n) => n.type === 'start');
  const cr = await runChain(frameP, agentStartNode ? agentStartNode.id : agentGraph.nodes[0].id);
  const durationMs = Date.now() - sStart;
  const finishedAt = new Date();

  const strategy = String(node.data.error_strategy || 'abort') as 'abort' | 'fallback';

  if (cr.error) {
    await queryDb(
      `UPDATE workflow_node_runs SET status='failed', error=$1, finished_at=$2, duration_ms=$3 WHERE id=$4`,
      [`Agent「${agentRow.name}」执行失败：${cr.error}`, finishedAt, durationMs, callerNodeRunId],
    );
    emitWorkflowEvent({
      type: 'node_failed',
      run_id: ctx.runId,
      node_id: node.id,
      node_type: 'agent_call',
      error: cr.error,
      duration_ms: durationMs,
    });
    if (strategy === 'fallback') {
      const fb = evaluateExprOrConst(node.data.agent_fallback_value, ctx.context);
      setScopeValue(ctx, node.id, fb);
      ctx.lastOutput = fb;
      return 'continue';
    }
    ctx.errors.push(`Agent Call「${node.data.label || node.id}」调用 Agent「${agentRow.name}」失败：${cr.error}`);
    await recordAudit({
      action: AUDIT.AGENT_CALL,
      actor: ctx.actorUserId ? { id: ctx.actorUserId } : null,
      resourceType: 'agent',
      resourceId: agentId,
      result: 'failure',
      errorMsg: cr.error,
      detail: { node_id: node.id, agent_name: agentRow.name, team_id: ctx.teamId ?? null, root_run_id: ctx.rootRunId ?? ctx.runId },
    }).catch(() => undefined);
    return 'stop';
  }

  // 被调 Agent 最终输出
  const agentFinal = agentScope.vars.__finalOutput__ ?? null;
  agentScope.vars.__finalOutput__ = agentFinal;

  // 输出映射：{{__finalOutput__}} 取被调 Agent 最终输出
  const outputMapping = (node.data.output_mapping as Record<string, unknown>) || {};
  const mapped: Record<string, unknown> = {};
  const mappingView: Record<string, unknown> = { ...scopeView(agentScope), __finalOutput__: agentFinal };
  if (Object.keys(outputMapping).length > 0) {
    for (const [k, tpl] of Object.entries(outputMapping)) {
      mapped[k] = evaluateExprOrConst(tpl, mappingView);
    }
  } else {
    mapped.output = agentFinal;
  }

  await queryDb(
    `UPDATE workflow_node_runs SET status='success', output=$1::jsonb, finished_at=$2, duration_ms=$3 WHERE id=$4`,
    [JSON.stringify({ agent_id: agentId, agent_name: agentRow.name, result: mapped, agent_run_status: 'success' }), finishedAt, durationMs, callerNodeRunId],
  );
  emitWorkflowEvent({
    type: 'node_completed',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: 'agent_call',
    output: mapped,
    duration_ms: durationMs,
  });

  setScopeValue(ctx, node.id, mapped);
  ctx.lastOutput = mapped;
  await recordAudit({
    action: AUDIT.AGENT_CALL,
    actor: ctx.actorUserId ? { id: ctx.actorUserId } : null,
    resourceType: 'agent',
    resourceId: agentId,
    result: 'success',
    detail: { node_id: node.id, agent_name: agentRow.name, team_id: ctx.teamId ?? null, root_run_id: ctx.rootRunId ?? ctx.runId, duration_ms: durationMs },
  }).catch(() => undefined);
  return 'continue';
}

// 解析被调 Agent 当前应执行的图：优先发布锁定版本，回退当前工作流图
async function resolveAgentGraph(agent: {
  workflow_id: string;
  published_version: number | null;
}): Promise<{ graph: GraphData | null }> {
  // 内部调用同样遵循"发布锁定版本优先"，draft 则用当前图
  const wfRes = await queryDb('SELECT graph_json FROM workflows WHERE id = $1', [agent.workflow_id]);
  if (wfRes.rows.length === 0) return { graph: null };
  const row = wfRes.rows[0] as { graph_json?: GraphData };
  let graph = (row.graph_json as GraphData) ?? null;
  if (agent.published_version != null) {
    const verRes = await queryDb(
      'SELECT graph_json FROM workflow_versions WHERE workflow_id = $1 AND version = $2 AND NOT is_draft LIMIT 1',
      [agent.workflow_id, agent.published_version],
    );
    if (verRes.rows.length > 0) {
      graph = (verRes.rows[0] as { graph_json: GraphData }).graph_json;
    }
  }
  return { graph };
}

async function recordSubgraphRun(
  ctx: ExecContext,
  node: GraphNode,
  subInput: Record<string, unknown>,
  output: unknown,
  error: string | undefined,
  sStart: number,
  finishedAt: Date,
  durationMs: number,
  subWorkflowId: string,
  subgraphInstanceId: string,
): Promise<void> {
  if (shouldPersist()) {
    await queryDb(
      `INSERT INTO workflow_node_runs
       (id, run_id, node_id, node_type, status, input, output, error, started_at, finished_at, duration_ms, scope_path, container_id, subgraph_depth, sub_workflow_id, subgraph_instance_id)
     VALUES ($1,$2,$3,'subgraph',$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        subgraphInstanceId,
        ctx.runId,
        node.id,
        error ? 'failed' : 'success',
        JSON.stringify(subInput),
        output !== null ? JSON.stringify(output) : null,
        error || null,
        new Date(sStart),
        finishedAt,
        durationMs,
        ctx.scope ? scopePath(ctx.scope) : null,
        ctx.containerId ?? null,
        (ctx.scope ? ctx.scope.depth : 0) + 1,
        subWorkflowId === '__inline__' ? null : subWorkflowId,
        subgraphInstanceId,
      ],
    );
  }
  emitWorkflowEvent({
    type: error ? 'node_failed' : 'node_completed',
    run_id: ctx.runId,
    node_id: node.id,
    node_type: 'subgraph',
    node_label: node.data.label || node.id,
    output,
    error: error || '',
    duration_ms: durationMs,
    subgraph_instance_id: subgraphInstanceId,
    sub_workflow_id: subWorkflowId === '__inline__' ? null : subWorkflowId,
  });
}

// ========== 主执行函数（指针式推进） ==========

export interface StartRunResult {
  runId: string;
  status: 'running' | 'failed';
  errorMessage?: string;
  startedAt: Date;
}

interface NormalizedTriggerInput {
  input: Record<string, unknown>;
  errors: string[];
}

/**
 * 归一触发输入：
 * - file / file_list → 解析成 { file_id, filename, mime, size_bytes, sha256 } 引用对象
 * - number / boolean / object → 按 Start 节点声明的类型转换
 * 解析失败不抛异常，而是收集到 errors，让 run 以 failed 记录落库（与图校验一致）。
 */
async function normalizeTriggerInput(
  graph: GraphData,
  raw: Record<string, unknown>,
): Promise<NormalizedTriggerInput> {
  const input: Record<string, unknown> = { ...raw };
  const errors: string[] = [];
  const startNode = graph.nodes.find((n) => n.type === 'start');
  const vars = startNode?.data.input_vars ?? [];

  for (const v of vars) {
    const name = v.name;
    if (!name) continue;
    const value = raw[name];
    if (value === undefined || value === null || value === '') continue;

    try {
      switch (v.type) {
        case 'file':
          input[name] = await resolveFileInput(value);
          break;
        case 'file_list':
          input[name] = await resolveFileListInput(value);
          break;
        case 'number': {
          const num = Number(value);
          if (Number.isNaN(num)) throw new Error('不是合法数字');
          input[name] = num;
          break;
        }
        case 'boolean':
          input[name] = value === true || value === 'true' || value === 1 || value === '1';
          break;
        case 'object':
          if (typeof value === 'string') input[name] = JSON.parse(value) as unknown;
          break;
        default:
          break;
      }
    } catch (e) {
      errors.push(`输入「${name}」无效：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return { input, errors };
}

/**
 * 启动工作流（异步模式）：
 * - 先做图校验和初始化
 * - 创建 running 状态的 run 记录
 * - 后台异步执行（通过事件总线推送进度）
 * - 立即返回 runId
 */
export interface RunOptions {
  teamId?: string | null;
  runKind?: 'workflow' | 'team' | 'agent';
  actorUserId?: string | null;
  /** 文件内容读取能力（node 运行时注入；调度器触发等无文件系统的场景可不传） */
  loadFileBytes?: FileByteLoader;
  parseFile?: FileParser;
}

export async function startWorkflowRun(
  workflowId: string,
  graph: GraphData,
  triggerInput: Record<string, unknown> = {},
  options: RunOptions = {},
): Promise<StartRunResult> {
  await ensureSchema();
  const runId = genId('run');
  const startedAt = new Date();

  // 触发输入归一：文件解析成引用对象、标量按类型转换
  const normalized = await normalizeTriggerInput(graph, triggerInput);
  triggerInput = normalized.input;

  // 初始校验（图结构 + 输入解析错误一并判定）
  const errors = validateGraph(graph).concat(normalized.errors);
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
    `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, started_at, run_kind, team_id, root_run_id, initiated_by)
     VALUES ($1, $2, 'running', $3::jsonb, $4, $5, $6, $1, $7)`,
    [
      runId,
      workflowId,
      JSON.stringify(triggerInput),
      startedAt,
      options.runKind || 'workflow',
      options.teamId ?? null,
      options.actorUserId ?? null,
    ],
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
    executeWorkflowMain(runId, workflowId, graph, triggerInput, startedAt, options).catch((err) => {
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
  options: RunOptions = {},
): Promise<RunResult> {
  await ensureSchema();
  const runId = genId('run');
  const startedAt = new Date();

  // 触发输入归一：文件解析成引用对象、标量按类型转换
  const normalized = await normalizeTriggerInput(graph, triggerInput);
  triggerInput = normalized.input;

  // 初始校验（图结构 + 输入解析错误一并判定）
  const errors = validateGraph(graph).concat(normalized.errors);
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
    `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, started_at, run_kind, team_id, root_run_id, initiated_by)
     VALUES ($1, $2, 'running', $3::jsonb, $4, $5, $6, $1, $7)`,
    [
      runId,
      workflowId,
      JSON.stringify(triggerInput),
      startedAt,
      options.runKind || 'workflow',
      options.teamId ?? null,
      options.actorUserId ?? null,
    ],
  );

  emitWorkflowEvent({
    type: 'run_started',
    run_id: runId,
    workflow_id: workflowId,
    trigger_input: triggerInput,
  });

  return executeWorkflowMain(runId, workflowId, graph, triggerInput, startedAt, options);
}

/**
 * 内核托管的图执行入口（形态 A / 画布统一使用）。
 *
 * 与 executeWorkflow 的差异只有两点：
 *   1. 不写旧 workflow_runs / workflow_node_runs / workflow_checkpoints，
 *      运行记录只落 kernel_instances（避免同一条流程两套记录）；
 *   2. runId 由内核提供（krun_<instanceId>），SSE 事件与断点恢复都用同一个 key。
 *
 * 节点执行器完全复用，节点级语义（LLM / 工具 / 条件 / 循环 / 并行 / 子图）不变。
 */
export async function runWorkflowGraph(
  workflowId: string,
  graph: GraphData,
  triggerInput: Record<string, unknown> = {},
  options: RunOptions & {
    runId?: string;
    onCheckpoint?: (nodeId: string, snapshot: Record<string, unknown>) => void | Promise<void>;
  } = {},
): Promise<RunResult> {
  await ensureSchema();
  const runId = options.runId ?? genId('run');
  const startedAt = new Date();

  const normalized = await normalizeTriggerInput(graph, triggerInput);
  triggerInput = normalized.input;

  const errors = validateGraph(graph).concat(normalized.errors);
  if (errors.length > 0) {
    const finishedAt = new Date();
    const errorMessage = errors.join('；');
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

  emitWorkflowEvent({
    type: 'run_started',
    run_id: runId,
    workflow_id: workflowId,
    trigger_input: triggerInput,
  });

  return PERSIST_SCOPE.run(
    { persist: false, onCheckpoint: options.onCheckpoint },
    () => executeWorkflowMain(runId, workflowId, graph, triggerInput, startedAt, options),
  );
}

// 真正的主执行逻辑（供 startWorkflowRun 和 executeWorkflow 共用）
async function executeWorkflowMain(
  runId: string,
  workflowId: string,
  graph: GraphData,
  triggerInput: Record<string, unknown>,
  startedAt: Date,
  options: RunOptions = {},
): Promise<RunResult> {
  // 从 start 节点开始
  const startNode = graph.nodes.find((n) => n.type === 'start');
  if (!startNode) {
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

  const rootScope = createRootScope(triggerInput);
  // 把触发输入的业务字段（非 sys/env）平铺到根作用域
  for (const [k, v] of Object.entries(triggerInput)) {
    if (k === 'sys' || k === 'env') continue;
    rootScope.vars[k] = v;
  }
  // query 平铺（兼容 {{query}} 老写法）
  if (triggerInput.query !== undefined) rootScope.vars.query = triggerInput.query;

  const counters: RunCounters = { parallel: 0, branches: 0, subgraph: 0, agentCall: 0, blackboardOps: 0 };
  const ac = new AbortController();

  // 顶层协作 run 黑板：随顶层 run 创建，按 rootRunId 严格隔离；parallel/subgraph/agent_call 默认共用
  const rootBlackboard = new Blackboard(runId, options.teamId ?? null, shouldPersist());
  rootScope.vars.blackboard = rootBlackboard.state;

  const frameP: FrameParams = {
    graph,
    runId,
    workflowId,
    scope: rootScope,
    counters,
    abortSignal: ac.signal,
    blackboard: rootBlackboard,
    teamId: options.teamId ?? null,
    rootRunId: runId,
    actorUserId: options.actorUserId ?? null,
    loadFileBytes: options.loadFileBytes,
    parseFile: options.parseFile,
  };

  const cr = await runChain(frameP, startNode.id);

  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();

  // waiting_human：保持挂起，不落终态
  if (cr.terminal === 'wait') {
    const waitingNodeId = cr.waitingNodeId;
    await queryDb(
      `UPDATE workflow_runs SET status = 'waiting_human', waiting_node_id = $1 WHERE id = $2`,
      [waitingNodeId, runId],
    );
    emitWorkflowEvent({
      type: 'human_waiting',
      run_id: runId,
      node_id: waitingNodeId,
    });
    return {
      runId,
      status: 'waiting_human',
      finalOutput: null,
      startedAt,
      durationMs,
      nodeResults: [],
      waitingNodeId,
    };
  }

  const errorMessage = cr.error;
  const runStatus: 'success' | 'failed' = errorMessage ? 'failed' : 'success';
  const finalOutput = errorMessage ? null : rootScope.vars.__finalOutput__ ?? rootScope.vars.query;

  await queryDb(
    `UPDATE workflow_runs
       SET status = $1, final_output = $2::jsonb, error_message = $3, finished_at = $4, duration_ms = $5,
           parallel_count = $6, total_branch_count = $7, subgraph_count = $8
     WHERE id = $9`,
    [
      runStatus,
      finalOutput !== undefined && finalOutput !== null ? JSON.stringify(finalOutput) : null,
      errorMessage || null,
      finishedAt,
      durationMs,
      counters.parallel,
      counters.branches,
      counters.subgraph,
      runId,
    ],
  );

  if (runStatus === 'success') {
    emitWorkflowEvent({
      type: 'run_completed',
      run_id: runId,
      status: 'success',
      final_output: finalOutput,
      duration_ms: durationMs,
    });
  } else {
    emitWorkflowEvent({
      type: 'run_failed',
      run_id: runId,
      status: 'failed',
      error_message: errorMessage,
      duration_ms: durationMs,
    });
  }

  return {
    runId,
    status: runStatus,
    finalOutput,
    errorMessage,
    startedAt,
    finishedAt,
    durationMs,
    nodeResults: [],
  };
}

// ====== 从 human 节点恢复执行 ======

export interface ResumeHumanParams {
  decision: 'approved' | 'rejected';
  comment?: string;
  modifications?: Record<string, unknown>;
  nodeData?: GraphNode['data']; // 可选，若有则用它的 on_reject / modify_schema 做校验
  /** 恢复执行也可能继续跑到带文件附件的 LLM 节点，需注入文件读取能力 */
  loadFileBytes?: FileByteLoader;
  parseFile?: FileParser;
  /** 实际决策人（users.id / 'system' / 'system:timeout'），写入 human 节点输出与审计 */
  approvedBy?: string;
}

export interface ResumeResult {
  success: boolean;
  error?: string;
  runId: string;
  status?: string;
}

export interface ResumeHumanStateInput {
  runId: string;
  workflowId: string;
  graph: GraphData;
  humanNodeId: string;
  /** 挂起时的作用域快照（旧链路来自 workflow_checkpoints，内核链路来自 kernel_checkpoints） */
  stateJson: Record<string, unknown>;
  decision: 'approved' | 'rejected';
  comment?: string;
  modifications?: Record<string, unknown>;
  approvedBy?: string;
  nodeData?: GraphNode['data'];
  teamId?: string | null;
  rootRunId?: string | null;
  /** true = 旧链路（写 workflow_runs/node_runs）；false = 内核托管（只落 kernel_instances） */
  persist: boolean;
  onCheckpoint?: (nodeId: string, snapshot: Record<string, unknown>) => void | Promise<void>;
  /** 后台续跑结束后的回调（内核链路用它收敛 shape_a_runs / 实例状态） */
  onComplete?: (status: 'success' | 'failed' | 'waiting_human') => void | Promise<void>;
  loadFileBytes?: FileByteLoader;
  parseFile?: FileParser;
}

/**
 * 用「已加载的图 + 快照」从 human 节点恢复。
 *
 * 两条链路共用：旧链路由 resumeFromHuman 从旧表读出图与快照后调用；
 * 内核链路由形态 E 从 kernel_checkpoints 读出快照后调用（不碰旧运行表）。
 */
export async function resumeHumanWithState(input: ResumeHumanStateInput): Promise<ResumeResult> {
  const { runId, humanNodeId, graph } = input;
  const { decision, comment, modifications = {} } = input;
  const approvedBy = input.approvedBy ?? 'system';

  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  const humanNode = nodeMap.get(humanNodeId);
  if (!humanNode) {
    return { success: false, error: '节点不存在', runId };
  }

  const nodeData = input.nodeData ?? humanNode.data;
  const approvalMode = (nodeData.approval_mode as string) || 'approve_reject';
  const modifySchema = (nodeData.modify_schema as string[]) || [];
  const onReject = (nodeData.on_reject as string) || 'abort';

  // 校验 modifications 权限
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

  // 构造 human 节点 output
  let humanOutput: Record<string, unknown>;
  if (decision === 'rejected' && onReject === 'fallback_value') {
    const fb = humanNode.data.fallback_value;
    humanOutput = {
      decision,
      comment: comment || '',
      approved_by: approvedBy,
      modifications: {},
      fallback_value: fb ?? null,
      value: fb ?? null,
    };
  } else {
    humanOutput = {
      decision,
      comment: comment || '',
      approved_by: approvedBy,
      modifications,
    };
  }

  const finishedAt = new Date();
  const nodeStatus = decision === 'rejected' && onReject === 'abort' ? 'failed' : 'success';
  const humanError = decision === 'rejected' && onReject === 'abort' ? '人工拒绝' : null;

  if (input.persist) {
    // 更新 node_run（从 waiting_human 变 success 或 failed）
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
  }

  emitWorkflowEvent({
    type: 'human_resolved',
    run_id: runId,
    node_id: humanNodeId,
    node_type: 'human',
    decision,
    comment: comment || '',
    modifications,
  });

  // rejected + abort：直接失败，不再续跑
  if (decision === 'rejected' && onReject === 'abort') {
    if (input.persist) {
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
    }
    emitWorkflowEvent({ type: 'run_failed', run_id: runId, error: '人工拒绝' });
    await input.onComplete?.('failed');
    return { success: true, runId, status: 'failed' };
  }

  // 从快照重建根作用域，应用 modifications 与 human 输出
  const rootScope = rebuildRootScope(input.stateJson);
  for (const [k, v] of Object.entries(modifications)) {
    rootScope.vars[k] = v;
  }
  rootScope.vars[humanNodeId] = humanOutput;

  // 历史 nodeResults（旧链路从旧表读；内核链路不回放旧表）
  let nodeResults: NodeRunResult[] = [];
  if (input.persist) {
    const historyRuns = await queryDb(
      `SELECT * FROM workflow_node_runs WHERE run_id = $1 ORDER BY started_at ASC`,
      [runId],
    );
    nodeResults = (historyRuns.rows as Array<Record<string, unknown>>).map((row) => ({
      nodeId: row.node_id as string,
      nodeType: row.node_type as string,
      status: row.status as NodeRunResult['status'],
      input: (row.input as Record<string, unknown>) ?? {},
      output: (row.output as Record<string, unknown>) ?? null,
      error: row.error as string | null | undefined,
      durationMs: (row.duration_ms as number) ?? 0,
      iteration: row.iteration as number | undefined,
    }));
    await queryDb(
      `UPDATE workflow_runs SET status = 'running', waiting_node_id = NULL WHERE id = $1`,
      [runId],
    );
  }
  void nodeResults;

  const startedAt = new Date();
  const counters: RunCounters = { parallel: 0, branches: 0, subgraph: 0, agentCall: 0, blackboardOps: 0 };
  const ac = new AbortController();
  const resumeBb = new Blackboard(runId, input.teamId ?? null, input.persist);
  rootScope.vars.blackboard = resumeBb.state;

  // 后台继续执行（不阻塞审批接口）
  setImmediate(() => {
    void PERSIST_SCOPE.run(
      { persist: input.persist, onCheckpoint: input.onCheckpoint },
      async () => {
        let finalStatus: 'success' | 'failed' | 'waiting_human' = 'success';
        try {
          const base: FrameParams = {
            graph,
            runId,
            workflowId: input.workflowId,
            scope: rootScope,
            counters,
            abortSignal: ac.signal,
            blackboard: resumeBb,
            teamId: input.teamId ?? null,
            rootRunId: input.rootRunId ?? runId,
            loadFileBytes: input.loadFileBytes,
            parseFile: input.parseFile,
          };
          const outEdges = graph.edges.filter((e) => e.source === humanNodeId);
          if (outEdges.length === 0) {
            await finalizeRun(base, startedAt);
          } else {
            const starts = unique(
              outEdges
                .map((e) => (e.sourceHandle === 'false' || e.sourceHandle === 'reject' ? null : e.target))
                .filter((v): v is string => Boolean(v)),
            );
            const cr = await runBranches(base, starts);
            if (cr.terminal === 'wait') finalStatus = 'waiting_human';
            else if (cr.terminal === 'stop' && cr.error) finalStatus = 'failed';
            await applyTerminal(base, cr, startedAt);
          }
        } catch (err) {
          finalStatus = 'failed';
          console.error('[resume] background continue error:', err);
          if (input.persist) {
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
          emitWorkflowEvent({
            type: 'run_failed',
            run_id: runId,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          if (input.persist) {
            // 旧链路：形态 A 的绑定记录跟随本次恢复的 run 终态收敛
            try {
              await queryDb(
                `UPDATE shape_a_runs s
                   SET status = COALESCE(r.status, s.status), updated_at = NOW()
                   FROM workflow_runs r
                  WHERE r.id = s.run_id AND s.run_id = $1`,
                [runId],
              );
            } catch (syncErr) {
              console.warn('[resume] shape_a_runs sync failed:', syncErr);
            }
          }
          try {
            await input.onComplete?.(finalStatus);
          } catch (cbErr) {
            console.warn('[resume] onComplete failed:', cbErr);
          }
        }
      },
    );
  });

  return { success: true, runId, status: 'running' };
}

/**
 * 从 human 节点的检查点恢复并继续执行
 * 幂等：如果节点已经被处理（非 waiting_human），直接返回当前状态
 *
 * 说明：这是旧链路（workflow_runs / workflow_node_runs）的恢复实现，
 * 保留用于历史数据回放；内核托管执行走 resumeHumanWithState（不碰旧表）。
 */
export async function resumeFromHuman(
  runId: string,
  humanNodeId: string,
  params: ResumeHumanParams,
): Promise<ResumeResult> {
  await ensureSchema();
  const { decision, comment, modifications = {} } = params;
  // 决策人：内核审批传入真实用户；旧画布/超时链路回退 system，保持既有输出兼容
  const approvedBy = params.approvedBy ?? 'system';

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
      approved_by: approvedBy,
      modifications: {},
      // 直接暴露 fallback_value 作为输出，方便后继引用
      fallback_value: fb ?? null,
      value: fb ?? null,
    };
  } else {
    humanOutput = {
      decision,
      comment: comment || '',
      approved_by: approvedBy,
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

  // 10. 从检查点快照重建根作用域
  const rootScope = rebuildRootScope(stateJson);

  // 11. 应用 modifications 到根作用域
  for (const [k, v] of Object.entries(modifications)) {
    rootScope.vars[k] = v;
  }

  // 12. 把 human 节点的 output 写入作用域命名空间
  rootScope.vars[humanNodeId] = humanOutput;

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

  const startedAt = new Date(run.started_at as string);
  const counters: RunCounters = { parallel: 0, branches: 0, subgraph: 0, agentCall: 0, blackboardOps: 0 };
  const ac = new AbortController();
  // 恢复执行时重建黑板（按同一顶层 run 归集后续操作）
  const resumeBb = new Blackboard(runId, (run.team_id as string | null) ?? null, true);
  rootScope.vars.blackboard = resumeBb.state;

  // 后台异步继续执行（不阻塞 approve 接口）
  setImmediate(async () => {
    try {
      const base: FrameParams = {
        graph,
        runId,
        workflowId: run.workflow_id as string,
        scope: rootScope,
        counters,
        abortSignal: ac.signal,
        blackboard: resumeBb,
        teamId: (run.team_id as string | null) ?? null,
        rootRunId: (run.root_run_id as string | null) ?? runId,
        loadFileBytes: params.loadFileBytes,
        parseFile: params.parseFile,
      };
      // human 节点已完成，从其各出边继续推进；无后继则正常收尾
      const outEdges = graph.edges.filter((e) => e.source === humanNodeId);
      if (outEdges.length === 0) {
        await finalizeRun(base, startedAt);
        return;
      }
      const starts = unique(
        outEdges
          .map((e) => (e.sourceHandle === 'false' || e.sourceHandle === 'reject' ? null : e.target))
          .filter((v): v is string => Boolean(v)),
      );
      const cr = await runBranches(base, starts);
      await applyTerminal(base, cr, startedAt);
    } catch (err) {
      console.error('[resume] background continue error:', err);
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
    } finally {
      // 形态 A 的绑定记录跟随本次恢复的 run 终态收敛。
      // 恢复是后台异步续跑，入口处只能拿到 running，必须在续跑结束后回写。
      try {
        await queryDb(
          `UPDATE shape_a_runs s
             SET status = COALESCE(r.status, s.status), updated_at = NOW()
             FROM workflow_runs r
            WHERE r.id = s.run_id AND s.run_id = $1`,
          [runId],
        );
      } catch (syncErr) {
        console.warn('[resume] shape_a_runs sync failed:', syncErr);
      }
    }
  });

  return { success: true, runId, status: 'running' };
}

// 检查某工作流是否被其它工作流的 subgraph 节点（workflow_ref / sub_workflow_id）引用
// 返回引用方工作流 id 列表（不含被检查工作流自身的自引用，自引用在保存时拦截）
export async function findWorkflowReferences(workflowId: string): Promise<string[]> {
  const res = await queryDb('SELECT id, graph_json FROM workflows WHERE id <> $1', [workflowId]);
  const referrers: string[] = [];
  for (const row of res.rows) {
    const g = (row as { graph_json?: GraphData }).graph_json;
    if (!g || !Array.isArray(g.nodes)) continue;
    const referenced = g.nodes.some(
      (n) =>
        n.type === 'subgraph' &&
        n.data?.subgraph_mode !== 'inline' &&
        (n.data?.sub_workflow_id === workflowId || n.data?.subgraph_id === workflowId),
    );
    if (referenced) referrers.push((row as { id: string }).id);
  }
  return referrers;
}
