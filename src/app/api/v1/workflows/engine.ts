import { queryDb } from '@/lib/db';
import { chatCompletion, chatCompletionStream } from '@/lib/litellm';
import { safeEvalBoolean, safeEvalValue, renderTemplate } from '@/lib/safe-expr';
import { emitWorkflowEvent } from './workflow-events';
import { recordAudit, AUDIT } from '@/lib/audit';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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


// ========== Schema 保障 ==========

let schemaEnsured = false;

export async function ensureSchema(): Promise<void> {
  if (schemaEnsured) return;
  try {
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS iteration INTEGER`,
    );
    // === Phase 5: parallel / join / subgraph ===
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS scope_path TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS container_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS branch_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS subgraph_depth INTEGER DEFAULT 0`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS subgraph_instance_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS sub_workflow_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS parent_node_run_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS parallel_count INTEGER DEFAULT 0`,
    );
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS total_branch_count INTEGER DEFAULT 0`,
    );
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS subgraph_count INTEGER DEFAULT 0`,
    );
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS active_branches JSONB DEFAULT '[]'::jsonb`,
    );
    // === Phase 5 批次2: 多智能体 / 黑板 / 团队 ===
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS team_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS root_run_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS run_kind TEXT NOT NULL DEFAULT 'workflow'`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS agent_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS agent_name TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS caller_node_run_id TEXT`,
    );
    await queryDb(
      `ALTER TABLE workflow_node_runs ADD COLUMN IF NOT EXISTS agent_instance_id TEXT`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_node_runs_agent ON workflow_node_runs(agent_id)`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_runs_team ON workflow_runs(team_id)`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_runs_root ON workflow_runs(root_run_id)`,
    );

    // 黑板操作轨迹（每次读写落库，用于运行结束后还原最终内容与关键写入轨迹）
    await queryDb(`
      CREATE TABLE IF NOT EXISTS blackboard_ops (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
        team_id TEXT,
        op TEXT NOT NULL,
        key TEXT NOT NULL,
        value JSONB,
        by_node TEXT,
        by_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_blackboard_ops_run ON blackboard_ops(run_id, created_at)`,
    );
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_blackboard_ops_key ON blackboard_ops(run_id, key, created_at)`,
    );
    // 分支级运行记录（用于并行段下钻 / 审计）
    await queryDb(`
      CREATE TABLE IF NOT EXISTS workflow_branch_runs (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
        parallel_id TEXT NOT NULL,
        branch_id TEXT NOT NULL,
        scope_path TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        branch_index INTEGER,
        started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        finished_at TIMESTAMPTZ,
        duration_ms INTEGER,
        output JSONB,
        error TEXT
      )
    `);
    await queryDb(
      `CREATE INDEX IF NOT EXISTS idx_branch_runs_run ON workflow_branch_runs(run_id, parallel_id)`,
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

// ========== 图校验 ==========

export function validateGraph(
  graph: GraphData,
  opts: { currentWorkflowId?: string; knownWorkflowIds?: Set<string>; knownAgentIds?: Set<string> } = {},
): string[] {
  const currentWorkflowId = opts.currentWorkflowId ?? '';
  const knownWorkflowIds = opts.knownWorkflowIds ?? new Set<string>();
  const knownAgentIds = opts.knownAgentIds ?? new Set<string>();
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
  const supportedTypes = new Set([
    'start', 'end', 'llm', 'tool', 'condition', 'loop', 'code', 'human',
    'parallel', 'join', 'subgraph', 'skill', 'agent_call', 'blackboard',
  ]);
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

  // ====== Parallel / Join / Subgraph 结构校验 ======
  for (const node of nodes) {
    if (node.type === 'parallel') {
      const branches = (node.data.branches as BranchSpec[] | undefined) || [];
      if (branches.length < 2) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」至少需要 2 个分支，当前 ${branches.length} 个`);
      }
      // 每条分支的入口节点必须存在
      for (const b of branches) {
        if (!nodeMap.has(b.headId)) {
          errors.push(`Parallel 节点「${node.data.label || node.id}」分支 ${b.id} 的入口节点 ${b.headId} 不存在`);
        }
      }
      // 并发策略合法性
      const policy: string = (node.data.concurrency_policy as string) || 'wait_all';
      if (!(['wait_all', 'wait_first', 'wait_n'] as string[]).includes(policy)) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」并发策略非法：${policy}`);
      }
      if (policy === 'wait_n') {
        const n = Number(node.data.wait_n_count ?? 0);
        if (!Number.isInteger(n) || n <= 0 || n > branches.length) {
          errors.push(`Parallel 节点「${node.data.label || node.id}」wait_n_count 必须为 1..分支数 的整数`);
        }
      }
      // 可选 join：join_for 指定的 join 节点必须存在且类型为 join
      const joinFor = node.data.join_for as string | undefined;
      if (joinFor && (!nodeMap.has(joinFor) || nodeMap.get(joinFor)?.type !== 'join')) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」绑定的 join 节点 ${joinFor} 不存在或类型错误`);
      }
    } else if (node.type === 'join') {
      const joinPolicyRaw: string = (node.data.join_policy as string) || (node.data.wait_type as string) || 'wait_all';
      const joinPolicy =
        joinPolicyRaw === 'race' ? 'wait_all' : joinPolicyRaw === 'wait_any' ? 'wait_first' : joinPolicyRaw;
      if (!(['wait_all', 'wait_first', 'wait_n'] as string[]).includes(joinPolicy)) {
        errors.push(`Join 节点「${node.data.label || node.id}」汇聚策略非法：${joinPolicyRaw}`);
      }
      if ((inCount[node.id] || 0) < 2) {
        errors.push(`Join 节点「${node.data.label || node.id}」至少需要 2 条入边，当前 ${inCount[node.id] || 0} 条`);
      }
    } else if (node.type === 'subgraph') {
      const subWorkflowId = node.data.sub_workflow_id as string | undefined;
      if (!subWorkflowId && node.data.subgraph_mode !== 'inline') {
        errors.push(`Subgraph 节点「${node.data.label || node.id}」未指定子工作流`);
      }
      if ((outCount[node.id] || 0) > 1) {
        errors.push(`Subgraph 节点「${node.data.label || node.id}」最多 1 条出边，当前 ${outCount[node.id] || 0} 条`);
      }
    }
  }

  // ====== Parallel ↔ Join 配对 / 分支汇入 校验 ======
  const parallelToJoin = new Map<string, string>();
  for (const node of nodes) {
    if (node.type !== 'parallel') continue;
    let jid: string | null = node.data.join_for as string | null;
    if (!jid) {
      const h = edges.find((e) => e.source === node.id && e.targetHandle === '__join__');
      if (h) jid = h.target;
    }
    if (!jid) {
      const joined = nodes.filter(
        (n) => n.type === 'join' && String(n.data.parallel_id || n.data.join_for || '') === node.id,
      );
      if (joined.length === 1) jid = joined[0].id;
    }
    if (!jid) {
      errors.push(`Parallel 节点「${node.data.label || node.id}」没有绑定任何 Join 节点`);
      continue;
    }
    if (!nodeMap.has(jid) || nodeMap.get(jid)?.type !== 'join') {
      errors.push(`Parallel 节点「${node.data.label || node.id}」绑定的 Join「${jid}」不存在或类型错误`);
      continue;
    }
    parallelToJoin.set(node.id, jid);

    // 每个显式分支的链必须能汇入该 join
    const branches = (node.data.branches as BranchSpec[] | undefined) || [];
    for (const b of branches) {
      if (!nodeMap.has(b.headId)) continue; // 入口缺失已报
      const visited = new Set<string>();
      const stack = [b.headId];
      let reachesJoin = false;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (visited.has(cur)) continue;
        visited.add(cur);
        if (cur === jid) {
          reachesJoin = true;
          break;
        }
        for (const e of edges) {
          if (e.source === cur && nodeMap.has(e.target)) stack.push(e.target);
        }
      }
      if (!reachesJoin) {
        errors.push(`Parallel 节点「${node.data.label || node.id}」分支 ${b.id} 未汇入其绑定的 Join「${jid}」`);
      }
    }
  }
  // Join 必须能找到对应的 Parallel
  for (const node of nodes) {
    if (node.type !== 'join') continue;
    const hasParallel =
      Array.from(parallelToJoin.values()).includes(node.id) ||
      nodes.some(
        (p) =>
          p.type === 'parallel' &&
          (p.data.join_for === node.id ||
            edges.some((e) => e.source === p.id && e.target === node.id)),
      );
    if (!hasParallel) {
      errors.push(`Join 节点「${node.data.label || node.id}」找不到对应的 Parallel 节点`);
    }
  }

  // ====== Subgraph 引用存在性（引用不存在的工作流） ======
  for (const node of nodes) {
    if (node.type !== 'subgraph' || node.data.subgraph_mode === 'inline') continue;
    const refId = (node.data.sub_workflow_id as string | undefined) || (node.data.subgraph_id as string | undefined);
    if (!refId) continue;
    if (refId === currentWorkflowId) {
      errors.push(`Subgraph 节点「${node.data.label || node.id}」不能引用工作流自身：${refId}`);
    } else if (knownWorkflowIds.size > 0 && !knownWorkflowIds.has(refId)) {
      errors.push(`Subgraph 节点「${node.data.label || node.id}」引用的工作流不存在：${refId}`);
    }
  }

  // ====== Agent Call / Blackboard 节点结构校验 ======
  const bbActions = new Set(['set', 'append', 'merge', 'remove', 'get']);
  for (const node of nodes) {
    if (node.type === 'agent_call') {
      const agentId = (node.data.agent_id as string | undefined) || '';
      if (!agentId.trim()) {
        errors.push(`Agent Call 节点「${node.data.label || node.id}」未配置 agent_id`);
      } else if (knownAgentIds.size > 0 && !knownAgentIds.has(agentId)) {
        errors.push(`Agent Call 节点「${node.data.label || node.id}」引用的 Agent 不存在：${agentId}`);
      }
      const es = node.data.error_strategy as string | undefined;
      if (es !== undefined && es !== 'abort' && es !== 'fallback') {
        errors.push(`Agent Call 节点「${node.data.label || node.id}」的 error_strategy 仅支持 abort/fallback`);
      }
    }
    if (node.type === 'blackboard') {
      const action = String(node.data.action || '').trim();
      if (!bbActions.has(action)) {
        errors.push(`Blackboard 节点「${node.data.label || node.id}」action 非法：${action || '(空)'}（仅支持 set/get/append/merge/remove）`);
        continue;
      }
      const key = String(node.data.blackboard_key ?? '').trim();
      if (!key) {
        errors.push(`Blackboard 节点「${node.data.label || node.id}」缺少 blackboard_key`);
      }
      const hasValue =
        node.data.value_expr !== undefined && node.data.value_expr !== null && String(node.data.value_expr).trim() !== '';
      if ((action === 'set' || action === 'append' || action === 'merge') && !hasValue) {
        errors.push(`Blackboard 节点「${node.data.label || node.id}」action=${action} 必须提供 value_expr`);
      }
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
  } catch (err) {
    status = 'failed';
    nodeError = err instanceof Error ? err.message : String(err);
  }

  const durationMs = Date.now() - nodeStart;
  const nodeFinishedAt = new Date();
  const nodeStartedAt = new Date(nodeStart);
  const sPath = ctx.scope ? scopePath(ctx.scope) : null;
  const sgDepth = ctx.scope ? ctx.scope.depth : 0;

  // 落库
  const isInsideSubgraph = (ctx.scope?.kind === 'subgraph') && !!ctx.subgraphInstanceId;
  const insideAgent = !!ctx.currentAgentId && !!ctx.agentInstanceId;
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
      JSON.stringify(nodeOutput),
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
      setScopeValue(ctx, k, v);
    }
  }
  // 2) 节点命名空间
  setScopeValue(ctx, node.id, output);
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
  setScopeValue(ctx, node.id, r.output);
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
  setScopeValue(ctx, node.id, r.output);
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
  setScopeValue(ctx, node.id, r.output);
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
}

// 构造一个 frame 执行上下文（context 为作用域链视图）
function createFrame(p: FrameParams): ExecContext {
  const nodeMap = new Map(p.graph.nodes.map((n) => [n.id, n]));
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

interface BranchSpec {
  id: string; // branch handle id
  index: number;
  headId: string;
  endId?: string;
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
    id: string; name: string; status: string; workflow_id: string;
    published_version: number | null; config: Record<string, unknown>;
  };
  // 内部调用允许 draft/published/unpublished（与外部 Bearer 仅 published 区分）
  const { graph: agentGraph } = await resolveAgentGraph(agentRow);
  if (!agentGraph) {
    const msg = `Agent「${agentRow.name}」绑定的工作流图缺失`;
    ctx.errors.push(msg);
    emitWorkflowEvent({ type: 'node_failed', run_id: ctx.runId, node_id: node.id, node_type: 'agent_call', error: msg });
    return 'stop';
  }

  // 入参映射（当前上下文 -> 被调 Agent 入参）
  const inputMapping = (node.data.input_mapping as Record<string, unknown>) || {};
  const agentInput: Record<string, unknown> = {};
  for (const [k, tpl] of Object.entries(inputMapping)) {
    agentInput[k] = evaluateExprOrConst(tpl, ctx.context);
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

  const frameP: FrameParams = {
    graph: agentGraph,
    runId: ctx.runId, // 复用同一顶层 run（事件/黑板/node_runs 同域）
    workflowId: agentRow.workflow_id,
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
    `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, started_at, run_kind, team_id, root_run_id)
     VALUES ($1, $2, 'running', $3::jsonb, $4, $5, $6, $1)`,
    [runId, workflowId, JSON.stringify(triggerInput), startedAt, options.runKind || 'workflow', options.teamId ?? null],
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
    `INSERT INTO workflow_runs (id, workflow_id, status, trigger_input, started_at, run_kind, team_id, root_run_id)
     VALUES ($1, $2, 'running', $3::jsonb, $4, $5, $6, $1)`,
    [runId, workflowId, JSON.stringify(triggerInput), startedAt, options.runKind || 'workflow', options.teamId ?? null],
  );

  emitWorkflowEvent({
    type: 'run_started',
    run_id: runId,
    workflow_id: workflowId,
    trigger_input: triggerInput,
  });

  return executeWorkflowMain(runId, workflowId, graph, triggerInput, startedAt, options);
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
  const rootBlackboard = new Blackboard(runId, options.teamId ?? null, true);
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
