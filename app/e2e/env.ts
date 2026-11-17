// 极简 .env 读取（与 scripts/db-init.mjs 的解析规则保持一致），供 globalSetup/Teardown 复用。
// 注意：Playwright 以 CJS 转译 TS，不能使用 import.meta；约定从 app/ 目录执行（pnpm test:e2e）。
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const APP_DIR = process.cwd();

function loadEnvFile(file: string): void {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim().replace(/^['"]|['"]$/g, '');
    if (!/^['"]/.test(m[2].trim())) value = value.replace(/\s+#.*$/, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

loadEnvFile(resolve(APP_DIR, '.env'));
loadEnvFile(resolve(APP_DIR, '.env.local'));

export function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('[e2e] DATABASE_URL 未配置，无法准备测试账号与种子数据');
  return url;
}
