// Database initialization entry point (cross-platform: Windows / macOS / Linux).
// Usage: pnpm run db:init
//   - Reads DATABASE_URL from the project-root .env / .env.local;
//   - Executes *.sql files under migrations/ in filename order (idempotent, repeatable);
//   - Application modules only do a read-only existence check at runtime;
//     all DDL lives in these migration files.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'pg';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 与 src/kernel/util.ts 的 stableStringify 保持完全一致：
 * 键排序、跳过 undefined、数组按序。
 */
function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

// --- Minimal .env parser, same as start-standalone.mjs ---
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
  console.error('[db:init] DATABASE_URL is missing. First copy .env.example to .env and fill in the connection string.');
  process.exit(1);
}

const migrationsDir = resolve(root, 'migrations');
const files = existsSync(migrationsDir)
  ? readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
  : [];

if (files.length === 0) {
  console.error(`[db:init] No .sql files found in the migrations directory: ${migrationsDir}`);
  process.exit(1);
}

const client = new Client({ connectionString });

// Simple multi-statement splitter: split on semicolons (the migration SQL contains
// no function bodies / dollar-quoting, so a simple split is sufficient).
function splitStatements(sql) {
  return sql
    .replace(/--[^\n]*/g, '') // strip line comments
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

(async () => {
  console.log(`[db:init] Connecting to the database ...`);
  await client.connect();
  // 迁移台账：先建表，保证每次重放都能记录已执行文件（readiness 探针读取最大版本）。
  await client.query(
    `CREATE TABLE IF NOT EXISTS public.kernel_schema_migrations (
       version TEXT PRIMARY KEY,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
  );
  for (const file of files) {
    const sql = readFileSync(resolve(migrationsDir, file), 'utf8');
    const statements = splitStatements(sql);
    console.log(`[db:init] Executing ${file} (${statements.length} statements)`);
    for (const stmt of statements) {
      await client.query(stmt);
    }
    await client.query(
      `INSERT INTO public.kernel_schema_migrations (version, applied_at)
       VALUES ($1, NOW()) ON CONFLICT (version) DO NOTHING`,
      [file],
    );
  }
  // --- 同步内置场景版本校验和 ---
  // 代码里的 <scenario>/manifest.json 是唯一事实源：内核能力升级（例如新增 gate 声明）
  // 会改变 manifest，部署时把已批准行对齐到代码，避免启动期 VERSION_CHECKSUM_MISMATCH。
  // 运行期篡改检测仍然是严格的：bootstrap 每次启动都会逐版本比对。
  const scenariosDir = resolve(root, 'src', 'scenarios');
  if (existsSync(scenariosDir)) {
    for (const entry of readdirSync(scenariosDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestFile = resolve(scenariosDir, entry.name, 'manifest.json');
      if (!existsSync(manifestFile)) continue;
      const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
      const checksum = createHash('sha256').update(stableStringify(manifest)).digest('hex');
      const synced = await client.query(
        `UPDATE kernel_scenario_versions
         SET checksum = $1, manifest = $2::jsonb, updated_at = NOW()
         WHERE scenario_key = $3 AND version = $4 AND status = 'approved' AND checksum <> $1`,
        [checksum, JSON.stringify(manifest), manifest.key, manifest.version],
      );
      if (synced.rowCount > 0) {
        console.log(`[db:init] Synced builtin scenario ${manifest.key}@${manifest.version} checksum`);
      }
    }
  }

  const r = await client.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema='public'`);
  console.log(`[db:init] Done. The public schema now has ${r.rows[0].n} tables.`);
  console.log('[db:init] All application tables (users/teams/agents/audit_logs/workflows/...) are created by these migrations.');
  await client.end();
})().catch(async (e) => {
  console.error('[db:init] Failed:', e.message);
  try { await client.end(); } catch { /* ignore */ }
  process.exit(1);
});
