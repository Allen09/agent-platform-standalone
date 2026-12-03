// 通用类型定义

export interface ApiResponse<T = unknown> {
  code: number;
  msg: string;
  data: T;
  /** 实际 HTTP 状态码（由 apiFetch 注入，便于错误提示带上状态码） */
  httpStatus?: number;
}

export interface PaginatedResponse<T> {
  list: T[];
  total: number;
  page: number;
  page_size: number;
}

export interface PaginationParams {
  page?: number;
  page_size?: number;
}

// ============ 模型管理 ============

export type ModelProvider =
  | 'openai'
  | 'anthropic'
  | 'azure'
  | 'bedrock'
  | 'custom';

export type BackoffAlgorithm = 'exponential' | 'linear' | 'none';

export interface ModelConfig {
  id: string;
  name: string;
  provider: ModelProvider;
  model_name: string;
  api_base: string;
  api_key: string; // 仅显示后四位
  api_key_masked?: boolean;
  connect_timeout: number; // ms
  read_timeout: number; // ms
  max_retries: number;
  retry_interval: number; // ms
  backoff_algorithm: BackoffAlgorithm;
  input_price_per_million: number; // 每百万 token 价格
  output_price_per_million: number;
  enabled: boolean;
  today_calls: number;
  today_cost: number;
  owner_id?: string | null;
  owner_name?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ModelAlias {
  id: string;
  alias: string; // 别名，如 default-model
  description: string;
  models: {
    model_id: string;
    model_name: string;
    weight: number; // 权重 0-100
    priority: number; // 优先级 1-10，数字越大越优先
  }[];
  enabled: boolean;
  created_at: string;
}

export interface VirtualKey {
  id: string;
  key: string; // sk-xxxx
  name: string;
  user_id?: string;
  team_id?: string;
  monthly_budget: number;
  used_budget: number;
  call_count: number;
  enabled: boolean;
  created_at: string;
  expires_at?: string;
}

// ============ 技能管理 ============

export type SkillStatus = 'draft' | 'published';

export interface Skill {
  id: string;
  name: string;
  description: string;
  version: string; // SemVer
  category: string;
  tags: string[];
  author: string;
  status: SkillStatus;
  content: string; // Markdown 内容
  last_modified: string;
  references: SkillFile[];
  scripts: SkillFile[];
  assets: SkillFile[];
}

export interface SkillFile {
  name: string;
  size: number;
  type: 'reference' | 'script' | 'asset';
  updated_at: string;
}

export interface SkillVersion {
  version: string;
  changelog: string;
  author: string;
  created_at: string;
}

export interface SkillListParams extends PaginationParams {
  keyword?: string;
  category?: string;
  tags?: string;
  status?: SkillStatus;
}

// ============ MCP 工具管理 ============

export type ToolVisibility = 'model_visible' | 'ui_only';
export type MCPConnectionStatus = 'connected' | 'disconnected' | 'error';

export interface MCPTool {
  id: string;
  name: string;
  description: string;
  param_count: number;
  source_service: string;
  visibility: ToolVisibility;
  status: 'enabled' | 'disabled';
  inputSchema: ToolParam[];
  today_calls: number;
  success_rate: number;
  avg_latency_ms: number;
}

export interface ToolParam {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  required: boolean;
  description: string;
  default?: unknown;
}

export interface MCPConnection {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'streamable_http';
  url?: string;
  command?: string;
  auth_type: 'none' | 'bearer' | 'apikey';
  auth_token?: string;
  status: MCPConnectionStatus;
  last_connected_at?: string;
  error_message?: string;
  created_at?: string;
}

export interface ToolDebugResult {
  success: boolean;
  result: unknown;
  latency_ms: number;
  error?: string;
}

// ============ Workflow ============

export type NodeType =
  | 'start'
  | 'end'
  | 'llm'
  | 'tool'
  | 'skill'
  | 'condition'
  | 'loop'
  | 'human'
  | 'code'
  | 'subgraph'
  | 'parallel'
  | 'join'
  | 'agent_call'
  | 'blackboard'
  | 'file_parse'
  | 'file_upload'
  | 'mechanism_model'
  | 'hybrid_model';

export type ErrorStrategy = 'abort' | 'retry' | 'fallback' | 'fail_branch';

export interface WorkflowNode {
  id: string;
  type: NodeType;
  position: { x: number; y: number };
  data: NodeData;
}

export interface WorkflowEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  // 条件分支边的条件表达式
  condition?: string;
  condition_label?: string;
}

export interface NodeData {
  label: string;
  disabled?: boolean;
  remark?: string;
  // 错误处理策略
  error_strategy?: ErrorStrategy;
  error_retry_count?: number;
  error_retry_interval?: number; // ms
  error_fallback_value?: string;

  // Start 节点
  input_vars?: InputVar[];
  // End 节点
  output_expr?: string;
  // LLM 节点
  model_alias?: string;
  skill_ids?: string[];
  prompt?: string;
  temperature?: number;
  /** 图片附件表达式（引用 Start 节点 file/file_list 变量，如 {{start_1.photo}}） */
  attach_files?: string;
  /** 文件解析节点：待解析文件表达式（如 {{start_1.photo}}） */
  file_source?: string;
  /** 文件解析节点：解析文本写入的变量名，默认 text */
  parse_output_name?: string;
  /** 文件解析节点：最大输出字符数，默认 20 万 */
  parse_max_chars?: number;
  /** 文件上传节点：已上传文件的引用（运行期由本节点输出给下游） */
  upload_file_id?: string;
  upload_filename?: string;
  upload_mime?: string;
  upload_size_bytes?: number;
  /** 文件过期时间（ISO），超期后节点运行会报错，需重新上传 */
  upload_expires_at?: string;
  // Tool 节点
  tool_id?: string;
  param_mapping?: Record<string, string>;

  // Mechanism Model 机理模型节点
  mechanism_model_id?: string;
  version_policy?: 'latest_published' | 'pinned';
  pinned_version?: number;
  line_id?: string;
  /** 输入变量 code → 表达式（如 {{start_1.temperature}}） */
  mechanism_input_mapping?: Record<string, string>;
  /** 参数覆盖：参数 code → 表达式或常量 */
  mechanism_params?: Record<string, string | number>;
  /** 可选数据源：运行期先拉取并铺底，映射/显式输入优先覆盖 */
  mechanism_data_source_id?: string;
  /** 数据源请求参数（GET query / POST body，留空不传） */
  mechanism_source_query?: Record<string, unknown>;
  /** 数据源自带值（变量编码 → 值）；仅 manual/workflow 数据源生效，作为上下文取值的兜底 */
  mechanism_source_values?: Record<string, unknown>;
  /** 严格量纲校验：true 时单位不匹配直接失败 */
  strict_unit?: boolean;

  // --- Phase 2 新增节点类型 ---
  // Skill 节点
  skill_id?: string;
  skill_priority?: number;
  skill_inject_position?: 'prefix' | 'suffix';

  // Condition 条件节点
  condition_type?: 'if_else' | 'switch';
  condition_expression?: string; // if_else 模式下的布尔表达式
  condition_variable?: string; // switch 模式下的变量引用
  switch_cases?: SwitchCase[];

  // Loop 循环节点
  loop_type?: 'count' | 'condition';
  loop_count?: number;
  loop_condition?: string;
  loop_break_condition?: string;
  loop_body_node_ids?: string[]; // 循环体内的节点（子图形式）

  // Human-in-the-loop 人工审批节点
  approval_prompt?: string; // 审批提示语，支持变量模板
  approval_mode?: 'approve_reject' | 'approve_modify'; // 审批模式
  modify_schema?: string[]; // 允许修改的变量列表（approve_modify 模式）
  on_reject?: 'abort' | 'continue' | 'fallback_value'; // 拒绝后的处理策略
  fallback_value?: string; // on_reject=fallback_value 时的默认输出
  timeout_seconds?: number; // 超时时间（秒）
  timeout_action?: 'approve' | 'reject' | 'abort'; // 超时动作

  // Code 代码节点
  code_language?: 'python' | 'javascript';
  code_content?: string;

  // Subgraph 子图节点
  subgraph_id?: string;
  sub_workflow_id?: string;
  subgraph_mode?: 'reference' | 'inline';
  subgraph_nodes?: WorkflowNode[];
  subgraph_edges?: WorkflowEdge[];
  subgraph_collapsed?: boolean;
  input_mapping?: Record<string, unknown>;
  output_mapping?: Record<string, unknown>;

  // --- Phase 5 并行 / Join ---
  concurrency_policy?: 'wait_all' | 'wait_first' | 'wait_n';
  wait_n_count?: number;
  branches?: ParallelBranch[];
  join_for?: string;
  join_policy?: 'wait_all' | 'wait_first' | 'wait_n';
  wait_type?: 'wait_all' | 'wait_any' | 'race';
  min_count?: number;
  on_multiple_errors?: 'fail_run' | 'ignore' | 'partial';

  // --- Phase 5 批次2: Agent Call / Blackboard ---
  // Agent Call 节点
  agent_id?: string;
  share_blackboard?: boolean;
  agent_fallback_value?: unknown;
  // Blackboard 节点
  action?: 'set' | 'append' | 'merge' | 'remove' | 'get';
  blackboard_key?: string;
  value_expr?: unknown;
  default_value?: unknown;

  // 运行时状态
  _status?: 'idle' | 'running' | 'success' | 'error' | 'skipped' | 'pending_human' | 'waiting_human';
  _result?: unknown;
  _error?: string;
  _duration_ms?: number;
  _streaming_output?: string; // 流式输出内容
  _iteration?: number; // 循环迭代次数
}

export interface ParallelBranch {
  id: string;
  index?: number;
  headId: string;
  endId?: string;
}

export interface InputVar {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'file' | 'file_list';
  required: boolean;  default_value?: string | number | boolean | Record<string, unknown>;
}

export interface SwitchCase {
  id: string;
  label: string;
  value: string;
  expression?: string;
}

export interface Workflow {
  id: string;
  name: string;
  version: string;
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  description?: string;
  created_at: string;
  updated_at: string;
}

export interface WorkflowExecutionResult {
  execution_id: string;
  status: 'running' | 'success' | 'failed' | 'suspended' | 'interrupted';
  node_statuses: Record<string, 'idle' | 'running' | 'success' | 'error' | 'skipped' | 'pending_human'>;
  outputs?: Record<string, unknown>;
  error?: string;
  started_at?: string;
  finished_at?: string;
  duration_ms?: number;
}

// --- Phase 2: 执行事件 ---
export type ExecutionEventType =
  | 'workflow_started'
  | 'workflow_finished'
  | 'workflow_failed'
  | 'workflow_suspended'
  | 'node_started'
  | 'node_finished'
  | 'node_error'
  | 'node_stream'
  | 'human_waiting'
  | 'human_resolved'
  | 'human_approval_requested';

export interface ExecutionEvent {
  event_type: ExecutionEventType;
  run_id: string;
  node_id?: string;
  status?: string;
  output?: unknown;
  error?: string;
  duration_ms?: number;
  chunk?: string; // 流式文本片段
  iteration?: number;
  // Human 审批相关
  approval_prompt?: string; // 已解析变量的审批提示
  approval_mode?: 'approve_reject' | 'approve_modify';
  modify_schema?: string[];
  timestamp: number;
}

// --- Phase 2: 检查点 ---
export interface Checkpoint {
  checkpoint_id: string;
  run_id: string;
  thread_id: string;
  node_id: string;
  state: Record<string, unknown>; // 完整执行状态快照
  node_outputs: Record<string, unknown>;
  pending_node_ids: string[];
  created_at: string;
}

// --- Phase 2: 版本管理 ---
export interface WorkflowVersion {
  id: string;
  workflow_id: string;
  version: number; // 整数版本号，草稿为 0
  label: string; // v1 / v2 / draft
  change_summary: string;
  graph_json: {
    nodes: WorkflowNode[];
    edges: WorkflowEdge[];
  };
  is_draft: boolean;
  created_by: string | null;
  created_at: string;
}

export interface VersionDiff {
  from: string;
  to: string;
  workflow_id: string;
  nodes_added: Array<{ id: string; type: string; label?: string }>;
  nodes_removed: Array<{ id: string; type: string; label?: string }>;
  nodes_modified: Array<{ id: string; type: string; label?: string; changed_fields: string[] }>;
  edges_added: Array<{ id: string; source: string; target: string }>;
  edges_removed: Array<{ id: string; source: string; target: string }>;
}

// --- Phase 2: 执行历史 ---
export interface ExecutionRecord {
  execution_id: string;
  workflow_id: string;
  workflow_version: string;
  status: 'running' | 'success' | 'failed' | 'suspended';
  trigger_type: 'manual' | 'api' | 'scheduled';
  started_at: string;
  finished_at?: string;
  duration_ms?: number;
  node_executions: NodeExecution[];
  inputs?: Record<string, unknown>;
  outputs?: Record<string, unknown>;
  error?: string;
}

export interface NodeExecution {
  node_id: string;
  node_type: NodeType;
  status: 'idle' | 'running' | 'success' | 'error' | 'skipped' | 'pending_human';
  started_at?: string;
  finished_at?: string;
  duration_ms?: number;
  inputs?: Record<string, unknown>;
  outputs?: unknown;
  error?: string;
  retry_count?: number;
}

// --- Phase 2: 人工审批 ---
export interface ApprovalRequest {
  approval_id: string;
  run_id: string;
  thread_id: string;
  node_id: string;
  message: string;
  status: 'pending' | 'approved' | 'rejected' | 'timeout';
  created_at: string;
  expires_at: string;
  timeout_action: 'reject' | 'continue' | 'suspend';
  decision_note?: string;
  decision_by?: string;
  modified_inputs?: Record<string, unknown>;
}

// ============ 对话 ============

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'tool';
  content: string;
  tool_calls?: ToolCall[];
  created_at: string;
}

export interface ChatSession {
  id: string;
  title: string;
  updated_at: string;
  message_count: number;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  status: 'pending' | 'running' | 'success' | 'error';
  result?: unknown;
}

export interface Conversation {
  id: string;
  title: string;
  last_message: string;
  updated_at: string;
  agent_id: string;
}

export interface AgentConfig {
  id: string;
  name: string;
  model_alias: string;
  skill_ids: string[];
  tool_ids: string[];
  system_prompt: string;
}
