// Self-hosted launcher (cross-platform: Windows / macOS / Linux).
// Responsibilities:
//   1) Read the project-root .env (without depending on dotenv) and inject it into env vars;
//   2) Validate required environment variables before starting (DATABASE_URL / AUTH_SECRET);
//      exit with a clear error if missing or invalid;
//   3) Start the Next standalone server with default HOSTNAME=0.0.0.0 and PORT=3000.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// --- Minimal .env parser (supports KEY=VALUE, # comments, quotes, export prefix) ---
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
    // Strip inline comments (only when the value is not quoted)
    if (!/^['"]/.test(value)) value = value.replace(/\s+#.*$/, '');
    // Remove a matching pair of quotes
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
  console.log(`[start] Loaded environment file: ${file}`);
}

// Load .env first (lower priority), then .env.local (only fills keys not already set)
loadEnvFile(resolve(root, '.env'));
loadEnvFile(resolve(root, '.env.local'));

// --- Pre-start validation: fail fast instead of silently using weak/empty config ---
const fatal = (msg) => {
  console.error('');
  console.error('================ Pre-start check failed ================');
  console.error(msg);
  console.error('Please copy .env.example to .env in the project root, fill it in, and retry.');
  console.error('==========================================================');
  process.exit(1);
};

if (!process.env.DATABASE_URL) {
  fatal('Missing required DATABASE_URL (PostgreSQL connection string), e.g.:\n  postgresql://postgres:PWD@127.0.0.1:5432/agent_platform?sslmode=disable');
}
if (!process.env.AUTH_SECRET) {
  fatal('Missing required AUTH_SECRET (used for cookie/session signing).\nPlease generate a random string of at least 32 characters, e.g.:\n  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
}
if (process.env.AUTH_SECRET.length < 32) {
  fatal(`AUTH_SECRET is only ${process.env.AUTH_SECRET.length} characters long; a random string of at least 32 characters is required (weak secrets are not allowed).`);
}

const serverJs = resolve(root, '.next/standalone/server.js');
if (!existsSync(serverJs)) {
  fatal(`Production server file not found: ${serverJs}\nPlease build first: pnpm run build:standalone`);
}

const hostname = process.env.HOSTNAME || '0.0.0.0';
const port = process.env.PORT || '3000';
process.env.HOSTNAME = hostname;
process.env.PORT = port;
process.env.NODE_ENV = process.env.NODE_ENV || 'production';
// 上传文件落盘根目录：默认项目根 var/files，避免落在 .next/standalone 被下次构建覆盖
process.env.FILE_STORAGE_DIR = process.env.FILE_STORAGE_DIR || resolve(root, 'var', 'files');

console.log(`[start] Starting production service: http://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${port}`);
console.log(`[start] DATABASE_URL configured; LLM_MODE=${process.env.LLM_MODE || '(default: auto / direct)'}; LLM_DEFAULT_MODEL=${process.env.LLM_DEFAULT_MODEL || '(auto: first enabled model)'}`);

const child = spawn(process.execPath, [serverJs], {
  cwd: resolve(root, '.next/standalone'),
  env: process.env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal) console.log(`[start] Service received signal ${signal} and stopped`);
  process.exit(code ?? 0);
});
const forward = (sig) => () => child.kill(sig);
process.on('SIGINT', forward('SIGINT'));
process.on('SIGTERM', forward('SIGTERM'));
