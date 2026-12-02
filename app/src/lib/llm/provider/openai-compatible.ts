// OpenAI 兼容协议的直连适配器
// 覆盖 openai / custom(deepseek、qwen、moonshot、doubao 等) / azure
import type {
  LlmToolCall,
  NormalizedRequest,
  NormalizedResult,
  ProviderAdapter,
  ProviderConfig,
} from '../types';

const DEFAULT_AZURE_API_VERSION = '2024-02-01';

interface OpenAiChatResponse {
  id?: string;
  model?: string;
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: LlmToolCall[];
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** api_base 可能已带 /chat/completions，也可能只到 /v1，两种情况都要兼容 */
function resolveChatUrl(apiBase: string): string {
  const base = stripTrailingSlash(apiBase);
  if (base.endsWith('/chat/completions')) return base;
  return `${base}/chat/completions`;
}

function buildBody(
  cfg: ProviderConfig,
  req: NormalizedRequest,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: cfg.modelName,
    messages: req.messages,
    stream: req.stream,
  };
  if (req.stream) {
    // 让流式响应在末尾返回真实 usage，记账需要
    body.stream_options = { include_usage: true };
  }
  if (req.temperature !== undefined) body.temperature = req.temperature;
  if (req.max_tokens !== undefined) body.max_tokens = req.max_tokens;
  if (req.top_p !== undefined) body.top_p = req.top_p;
  if (req.response_format) body.response_format = req.response_format;
  if (req.tools && req.tools.length > 0) {
    body.tools = req.tools;
    body.tool_choice = req.tool_choice ?? 'auto';
  }
  return body;
}

function parseJson(json: unknown, cfg: ProviderConfig): NormalizedResult {
  const data = json as OpenAiChatResponse | null;
  const usage = data?.usage;
  const message = data?.choices?.[0]?.message;
  return {
    id: data?.id,
    model: data?.model || cfg.modelName,
    content: message?.content || '',
    tool_calls: message?.tool_calls,
    usage: usage
      ? {
          prompt_tokens: Number(usage.prompt_tokens || 0),
          completion_tokens: Number(usage.completion_tokens || 0),
          reasoning_tokens: Number(usage.completion_tokens_details?.reasoning_tokens || 0),
          total_tokens: Number(
            usage.total_tokens ||
              Number(usage.prompt_tokens || 0) + Number(usage.completion_tokens || 0),
          ),
        }
      : undefined,
  };
}

export const openaiCompatible: ProviderAdapter = {
  name: 'openai-compatible',
  supported: true,
  buildUrl(cfg) {
    return resolveChatUrl(cfg.apiBase);
  },
  buildHeaders(cfg) {
    return {
      Authorization: `Bearer ${cfg.apiKey}`,
      'Content-Type': 'application/json',
    };
  },
  buildBody,
  parseJson,
};

/**
 * Azure OpenAI：URL 形如 {base}/openai/deployments/{deployment}/chat/completions?api-version=...
 * 鉴权用 api-key 头，deployment 取模型名。
 */
export const azureOpenAi: ProviderAdapter = {
  name: 'azure-openai',
  supported: true,
  buildUrl(cfg) {
    const base = stripTrailingSlash(cfg.apiBase);
    if (base.endsWith('/chat/completions')) {
      return `${base}${base.includes('?') ? '&' : '?'}api-version=${DEFAULT_AZURE_API_VERSION}`;
    }
    if (base.includes('/openai/deployments/')) {
      return `${base}/chat/completions?api-version=${DEFAULT_AZURE_API_VERSION}`;
    }
    return `${base}/openai/deployments/${encodeURIComponent(cfg.modelName)}/chat/completions?api-version=${DEFAULT_AZURE_API_VERSION}`;
  },
  buildHeaders(cfg) {
    return {
      'api-key': cfg.apiKey,
      'Content-Type': 'application/json',
    };
  },
  buildBody,
  parseJson,
};
