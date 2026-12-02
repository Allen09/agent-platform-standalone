import { Pool, type PoolConfig } from 'pg';
import { queryDb } from '@/lib/db';
import { KernelError } from '../errors';

const pools = new Map<string, Pool>();

interface ExternalConnection {
  protocol: string;
  config: Record<string, unknown> | null;
  credential_ref: string | null;
  enabled: boolean;
}

function resolveEnv(value: string): string | null {
  if (!value.startsWith('env:')) return null;
  const name = value.slice(4).trim();
  if (!name) return null;
  return process.env[name] ?? null;
}

async function resolvePoolConfig(input: {
  tenantId: string;
  connectionRef: string;
}): Promise<PoolConfig> {
  const direct = resolveEnv(input.connectionRef);
  if (direct) {
    return {
      connectionString: direct,
      max: 4,
      idleTimeoutMillis: 30_000,
      application_name: 'agent-platform-dataset-broker',
      options: '-c default_transaction_read_only=on',
    };
  }

  const { rows } = await queryDb<ExternalConnection>(
    `SELECT protocol, config, credential_ref, enabled
     FROM kernel_external_connections
     WHERE tenant_id = $1 AND key = $2 LIMIT 1`,
    [input.tenantId, input.connectionRef],
  );
  const row = rows[0];
  if (!row || !row.enabled) {
    throw new KernelError('DATASET_NOT_FOUND', '数据集连接不存在或未启用');
  }
  if (row.protocol !== 'postgres') {
    throw new KernelError('DATASET_DISABLED', '数据集连接不是 PostgreSQL');
  }
  const config = row.config ?? {};
  const credential = row.credential_ref ? resolveEnv(row.credential_ref) : null;
  if (!credential) {
    throw new KernelError('DATASET_NOT_FOUND', '数据集连接缺少可用凭据');
  }
  return {
    host: typeof config.host === 'string' ? config.host : undefined,
    port: typeof config.port === 'number' ? config.port : undefined,
    database: typeof config.database === 'string' ? config.database : undefined,
    user: typeof config.user === 'string' ? config.user : undefined,
    password: credential,
    ssl: config.ssl === true ? { rejectUnauthorized: true } : undefined,
    max: 4,
    idleTimeoutMillis: 30_000,
    application_name: 'agent-platform-dataset-broker',
    options: '-c default_transaction_read_only=on',
  };
}

export async function getDatasetPool(input: {
  tenantId: string;
  connectionRef: string;
}): Promise<Pool> {
  const key = `${input.tenantId}:${input.connectionRef}`;
  const existing = pools.get(key);
  if (existing) return existing;
  const config = await resolvePoolConfig(input);
  const pool = new Pool(config);
  pools.set(key, pool);
  return pool;
}

export async function closeDatasetPools(): Promise<void> {
  const all = Array.from(pools.values());
  pools.clear();
  await Promise.all(all.map((pool) => pool.end().catch(() => undefined)));
}
