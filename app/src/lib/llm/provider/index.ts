// provider 适配器工厂
import type { ProviderAdapter } from '../types';
import { azureOpenAi, openaiCompatible } from './openai-compatible';

/** 暂不支持直连的 provider：返回 supported=false 的占位适配器 */
function unsupported(name: string): ProviderAdapter {
  return {
    name,
    supported: false,
    buildUrl() {
      throw new Error(`${name} 暂不支持直连`);
    },
    buildHeaders() {
      throw new Error(`${name} 暂不支持直连`);
    },
    buildBody() {
      throw new Error(`${name} 暂不支持直连`);
    },
    parseJson() {
      throw new Error(`${name} 暂不支持直连`);
    },
  };
}

/**
 * 按 models.provider 取适配器。
 * custom 视为 OpenAI 兼容（deepseek / qwen / moonshot / doubao 等均属此类）。
 */
export function getAdapter(provider: string): ProviderAdapter {
  switch ((provider || '').toLowerCase()) {
    case 'openai':
    case 'custom':
    case 'deepseek':
    case 'qwen':
    case 'moonshot':
    case 'doubao':
      return openaiCompatible;
    case 'azure':
      return azureOpenAi;
    case 'anthropic':
      return unsupported('anthropic');
    case 'bedrock':
      return unsupported('bedrock');
    default:
      return unsupported(provider || 'unknown');
  }
}
