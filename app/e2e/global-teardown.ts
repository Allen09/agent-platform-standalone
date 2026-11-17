/**
 * E2E 全局清理：删除测试账号与 E2E- 前缀的 runtime / 数据源，避免污染演示数据。
 */
import pg from 'pg';
import { requireDatabaseUrl } from './env';

export default async function globalTeardown(): Promise<void> {
  const client = new pg.Client({ connectionString: requireDatabaseUrl() });
  await client.connect();
  try {
    await client.query(`DELETE FROM public.mechanism_runtimes WHERE name LIKE 'E2E-%'`);
    await client.query(`DELETE FROM public.mechanism_data_sources WHERE name LIKE 'E2E-%'`);
    await client.query(`DELETE FROM public.users WHERE email = $1`, ['e2e-mechanism@platform.local']);
  } finally {
    await client.end();
  }
}
