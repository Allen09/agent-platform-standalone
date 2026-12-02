// LLM 直连适配层的内部类型
// 仅服务端使用，不要在前端组件中导入

/** 多模态内容分片（OpenAI 兼容格式） */
export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | LlmContentPart[];
  name?: string;
  /** assistant 消息携带的工具调用 */
  tool_calls?: LlmToolCall[];
  /** tool 消息对应的一次工具调用 id */
  tool_call_id?: string;
}

/** 模型返回的函数调用（OpenAI 兼容格式） */
export interface LlmToolCall {
  id: string;
  type?: string;
  function: {
    name: string;
    arguments: string;
  };
}

export interface LlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  /** 推理模型的思维链 token（通常已计入 completion_tokens） */
  reasoning_tokens?: number;
  total_tokens: number;
}

/**
 * 一次调用的完整连接配置。
 * 由 models 表（含别名解析）得出，适配器只消费这个结构，不再回查数据库。
 */
export interface ProviderConfig {
  /** 实际发给厂商的模型名 */
  modelName: string;
  /** openai | azure | anthropic | bedrock | custom */
  provider: string;
  /** 供应商 API 地址，通常已含版本路径（如 https://api.deepseek.com/v1） */
  apiBase: string;
  apiKey: string;
  connectTimeout: number;
  readTimeout: number;
  maxRetries: number;
  retryInterval: number;
  backoff: string;
  inputPrice: number;
  outputPrice: number;
}

/** 归一化后的请求体，与具体厂商无关 */
export interface NormalizedRequest {
  model: string;
  messages: LlmMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream: boolean;
  timeout: number;
  /** 结构化输出约束（OpenAI 兼容的 response_format，原样透传） */
  response_format?: Record<string, unknown>;
  /** 可调用的工具定义（OpenAI 兼容 tools） */
  tools?: unknown[];
  tool_choice?: unknown;
}

export interface NormalizedResult {
  id?: string;
  model: string;
  content: string;
  usage?: LlmUsage;
  tool_calls?: LlmToolCall[];
}

export interface ProviderAdapter {
  readonly name: string;
  /** false 表示该 provider 暂不支持直连，只能交给兼容中转服务 */
  readonly supported: boolean;
  buildUrl(cfg: ProviderConfig, stream: boolean): string;
  buildHeaders(cfg: ProviderConfig): Record<string, string>;
  buildBody(cfg: ProviderConfig, req: NormalizedRequest): Record<string, unknown>;
  parseJson(json: unknown, cfg: ProviderConfig): NormalizedResult;
}
