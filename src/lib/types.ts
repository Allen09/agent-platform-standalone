// 通用类型定义

export interface ApiResponse<T = unknown> {
  code: number;
  msg: string;
  data: T;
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
}

export interface ToolDebugResult {
  success: boolean;
  result: unknown;
  latency_ms: number;
  error?: string;
}

// ============ Workflow ============

export type NodeType = 'start' | 'end' | 'llm' | 'tool';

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
}

export interface NodeData {
  label: string;
  disabled?: boolean;
  remark?: string;
  // Start 节点
  input_vars?: InputVar[];
  // End 节点
  output_expr?: string;
  // LLM 节点
  model_alias?: string;
  skill_id?: string;
  prompt?: string;
  temperature?: number;
  // Tool 节点
  tool_id?: string;
  param_mapping?: Record<string, string>;
  // 运行时状态
  _status?: 'idle' | 'running' | 'success' | 'error';
  _result?: unknown;
}

export interface InputVar {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object';
  required: boolean;
  default_value?: string;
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
  status: 'running' | 'success' | 'failed';
  node_statuses: Record<string, 'idle' | 'running' | 'success' | 'error'>;
  outputs?: Record<string, unknown>;
  error?: string;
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
