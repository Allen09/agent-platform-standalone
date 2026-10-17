// 数据库初始化入口（跨平台：Windows / macOS / Linux）。
// 用法：pnpm run db:init
//   - 读取项目根目录 .env / .env.local 中的 DATABASE_URL；
//   - 依次执行 migrations/ 目录下按文件名排序的 *.sql（幂等，可重复执行）；
//   - 应用侧各模块的 ensureSchema() 会在首次启动/登录时再幂等地补齐其余表与列。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// --- 与 start-standalone.mjs 一致的最小 .env 解析 ---
function loadEnvFile(file) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    let value = m[2].trim();
    if (!/^['"]/.test(value)) value = value.replace(/\s+#.*$/, '');
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile(resolve(root, '.env'));
loadEnvFile(resolve(root, '.env.local'));

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('[db:init] 缺少 DATABASE_URL。请先复制 .env.example 为 .env 并填写数据库连接串。');
  process.exit(1);
}

const migrationsDir = resolve(root, 'migrations');
const files = existsSync(migrationsDir)
  ? readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
  : [];

if (files.length === 0) {
  console.error(`[db:init] migrations 目录无 .sql 文件: ${migrationsDir}`);
  process.exit(1);
}

const client = new Client({ connectionString });

// 简单的多语句拆分：按分号拆分（迁移 SQL 内不含函数体/美元引用，简单拆分足够）
function splitStatements(sql) {
  return sql
    .replace(/--[^\n]*/g, '') // 去行注释
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

(async () => {
  console.log(`[db:init] 连接数据库 ...`);
  await client.connect();
  for (const file of files) {
    const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
    const statements = splitStatements(sql);
    console.log(`[db:init] 执行 ${file}（${statements.length} 条语句）`);
    for (const stmt of statements) {
      await client.query(stmt);
    }
  }
  const r = await client.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'`);
  console.log(`[db:init] 完成。当前 public schema 共 ${r.rows[0].n} 张表。`);
  console.log('[db:init] 提示：users/teams 等应用表将在首次启动与登录时由应用 ensureSchema() 自动幂等创建。');
  await client.end();
})().catch(async (e) => {
  console.error('[db:init] 失败：', e.message);
  try { await client.end(); } catch { /* ignore */ }
  process.exit(1);
});
