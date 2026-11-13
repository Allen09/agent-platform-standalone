import { queryDb } from '@/lib/db';
import type { CacheApi } from '../contracts';
import { sha256, stableStringify } from '../util';

function keyPath(parts: unknown[]): string {
  return parts
    .map((part) => {
      if (typeof part === 'string' || typeof part === 'number' || typeof part === 'boolean') {
        return String(part);
      }
      return sha256(stableStringify(part)).slice(0, 16);
    })
    .join('/');
}

/**
 * 缓存（K1 只提供能力，形态 B 在 K2 才使用）。
 *
 * 关键约束：缓存键必须绑定权限范围。同一份结果对 A 可见、对 B 不可见时，
 * 不能因为换了个人就命中同一条缓存 —— 这是数据分析场景最容易踩的坑。
 *
 * 场景不关心：键怎么算、过期怎么清、范围怎么隔离。
 * 场景必须做：put 时显式给出 authzScope（例如 `role:member|org:<id>`）。
 */
export function createCacheApi(input: {
  scenarioKey: string;
  tenantId: string;
  authzScope: () => string;
}): CacheApi {
  const { scenarioKey, tenantId, authzScope } = input;

  return {
    async get(parts) {
      const path = keyPath(parts);
      const key = sha256(`${tenantId}|${scenarioKey}|${path}`);
      const scope = authzScope();
      const { rows } = await queryDb<{ value: unknown; authz_scope: string }>(
        `SELECT value, authz_scope FROM kernel_cache
         WHERE cache_key = $1 AND scenario_key = $2 AND tenant_id = $3
           AND (expires_at IS NULL OR expires_at > NOW())
         LIMIT 1`,
        [key, scenarioKey, tenantId],
      );
      const row = rows[0];
      if (!row) return null;
      // 权限范围不一致：视为未命中，绝不跨范围复用
      if (row.authz_scope !== scope) return null;
      return row.value;
    },

    async put(parts, value, opts) {
      if (!opts.authzScope) {
        throw new Error('CACHE_SCOPE_REQUIRED');
      }
      const path = keyPath(parts);
      const key = sha256(`${tenantId}|${scenarioKey}|${path}`);
      const expires = new Date(Date.now() + Math.max(1, opts.ttlSeconds) * 1000).toISOString();
      await queryDb(
        `INSERT INTO kernel_cache (cache_key, tenant_id, key_path, scenario_key, authz_scope, value, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
         ON CONFLICT (cache_key) DO UPDATE
           SET key_path = EXCLUDED.key_path,
               authz_scope = EXCLUDED.authz_scope,
               value = EXCLUDED.value,
               expires_at = EXCLUDED.expires_at`,
        [key, tenantId, path, scenarioKey, opts.authzScope, JSON.stringify(value ?? null), expires],
      );
    },

    async invalidate(prefixParts) {
      const prefix = keyPath(prefixParts);
      await queryDb(
        `DELETE FROM kernel_cache
         WHERE scenario_key = $1 AND tenant_id = $3 AND (key_path = $2 OR key_path LIKE $2 || '/%')`,
        [scenarioKey, prefix, tenantId],
      );
    },
  };
}
