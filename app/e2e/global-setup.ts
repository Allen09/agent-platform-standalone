/**
 * E2E 全局准备：
 * 1) 直接写库创建专用测试账号（admin，仅本套件使用）；
 * 2) 调真实登录接口，把 platform_session cookie 落到 storageState；
 * 3) 清理上一轮遗留的 E2E- 前缀数据，保证可重复运行。
 *
 * 不 mock 任何业务接口，认证走真实 /api/v1/auth/login。
 */
import { request, type FullConfig } from '@playwright/test';
import crypto from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import pg from 'pg';
import { APP_DIR, requireDatabaseUrl } from './env';

export const E2E_EMAIL = 'e2e-mechanism@platform.local';
export const E2E_PASSWORD = 'E2e!Passw0rd-2026';
const E2E_USER_ID = 'u-e2e-mechanism';

function hashPassword(password: string): { hash: string; salt: string } {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto
    .scryptSync(password, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 })
    .toString('hex');
  return { hash, salt };
}

export default async function globalSetup(config: FullConfig): Promise<void> {
  const baseURL = process.env.E2E_BASE_URL
    || config.projects[0]?.use?.baseURL
    || 'http://127.0.0.1:3101';

  const client = new pg.Client({ connectionString: requireDatabaseUrl() });
  await client.connect();
  try {
    const { hash, salt } = hashPassword(E2E_PASSWORD);
    await client.query(
      `INSERT INTO public.users
         (id, email, display_name, status, role, password_hash, password_salt, must_change_password)
       VALUES ($1,$2,$3,'active','admin',$4,$5,false)
       ON CONFLICT (email) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         status = 'active',
         role = 'admin',
         password_hash = EXCLUDED.password_hash,
         password_salt = EXCLUDED.password_salt,
         must_change_password = false,
         failed_count = 0,
         locked_until = NULL,
         updated_at = NOW()`,
      [E2E_USER_ID, E2E_EMAIL, 'E2E 测试管理员', hash, salt],
    );
    // 清理上一轮残留（名称前缀约定）
    await client.query(`DELETE FROM public.mechanism_runtimes WHERE name LIKE 'E2E-%'`);
    await client.query(`DELETE FROM public.mechanism_data_sources WHERE name LIKE 'E2E-%'`);
  } finally {
    await client.end();
  }

  const ctx = await request.newContext({ baseURL });
  const res = await ctx.post('/api/v1/auth/login', {
    data: { email: E2E_EMAIL, password: E2E_PASSWORD },
  });
  if (!res.ok()) {
    throw new Error(`[e2e] 登录失败：HTTP ${res.status()} ${await res.text()}`);
  }
  const statePath = resolve(APP_DIR, 'e2e/.auth/state.json');
  mkdirSync(dirname(statePath), { recursive: true });
  await ctx.storageState({ path: statePath });
  await ctx.dispose();
}
