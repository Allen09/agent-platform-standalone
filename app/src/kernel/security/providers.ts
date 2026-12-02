/**
 * 外部凭据 provider 插槽。
 *
 * 当前部署没有 Vault/KMS，因此默认实现明确报「不可用」；
 * 接入时只需替换这里的具体实现，`resolveSecretRef()` 与业务引用语法都不变。
 */
import { SecretRefError, type ParsedSecretRef } from './types';

export interface SecretProviderContext {
  tenantId: string;
  purpose?: string;
  env: Record<string, string | undefined>;
  actorId?: string | null;
}

export interface SecretProvider {
  kind: 'vault' | 'kms';
  resolve(ref: ParsedSecretRef, ctx: SecretProviderContext): Promise<string>;
}

function unavailable(kind: 'vault' | 'kms'): SecretProvider {
  return {
    kind,
    async resolve(): Promise<string> {
      throw new SecretRefError(
        'provider_unavailable',
        `凭据 provider 暂不可用：${kind}（当前部署未配置 Vault/KMS）`,
        { provider: kind },
      );
    },
  };
}

export const REMOTE_SECRET_PROVIDERS: Record<'vault' | 'kms', SecretProvider> = {
  vault: unavailable('vault'),
  kms: unavailable('kms'),
};
