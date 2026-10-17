// 自托管启动器（跨平台：Windows / macOS / Linux）。
// 职责：
//   1) 读取项目根目录 .env（不依赖 dotenv），注入到环境变量；
//   2) 启动前校验关键环境变量（DATABASE_URL / AUTH_SECRET），缺失或不合规直接中文报错退出；
//   3) 以默认 HOSTNAME=0.0.0.0、PORT=3000 启动 Next standalone 服务器。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// --- 最小 .env 解析器（支持 KEY=VALUE、#注释、引号、export 前缀） ---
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
    // 去除行内注释（仅当值未加引号时）
    if (!/^['"]/.test(value)) value = value.replace(/\s+#.*$/, '');
    // 去除成对引号
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
  console.log(`[start] 已加载环境变量文件: ${file}`);
}

// 先加载低优先级 .env，再加载 .env.local（其中的值仅在尚未设置时生效，不覆盖 .env / 系统环境变量）
loadEnvFile(resolve(root, '.env'));
loadEnvFile(resolve(root, '.env.local'));

// --- 启动前校验：缺失即报错退出，绝不静默使用弱密钥/空配置 ---
const fatal = (msg) => {
  console.error('');
  console.error('================ 启动前检查失败 ================');
  console.error(msg);
  console.error('请在项目根目录复制 .env.example 为 .env 并填写后重试。');
  console.error('================================================');
  process.exit(1);
};

if (!process.env.DATABASE_URL) {
  fatal('缺少必需环境变量 DATABASE_URL（PostgreSQL 连接串），例如：\n  postgresql://postgres:PWD@127.0.0.1:5432/agent_platform?sslmode=disable');
}
if (!process.env.AUTH_SECRET) {
  fatal('缺少必需环境变量 AUTH_SECRET（用于 Cookie/会话签名）。\n请生成一个长度 >= 32 的随机字符串，例如：\n  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
}
if (process.env.AUTH_SECRET.length < 32) {
  fatal(`AUTH_SECRET 长度仅 ${process.env.AUTH_SECRET.length} 位，要求至少 32 位随机字符串（禁止使用弱密钥）。`);
}

const serverJs = resolve(root, '.next/standalone/server.js');
if (!existsSync(serverJs)) {
  fatal(`未找到生产服务器文件: ${serverJs}\n请先执行构建：pnpm run build:standalone`);
}

const hostname = process.env.HOSTNAME || '0.0.0.0';
const port = process.env.PORT || '3000';
process.env.HOSTNAME = hostname;
process.env.PORT = port;
process.env.NODE_ENV = process.env.NODE_ENV || 'production';

console.log(`[start] 启动生产服务: http://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${port}`);
console.log(`[start] DATABASE_URL 已配置；LITELLM_BASE_URL=${process.env.LITELLM_BASE_URL || '(未设置，将用 app_settings 表)'}`);

const child = spawn(process.execPath, [serverJs], {
  cwd: resolve(root, '.next/standalone'),
  env: process.env,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (signal) console.log(`[start] 服务收到信号 ${signal} 已停止`);
  process.exit(code ?? 0);
});
const forward = (sig) => () => child.kill(sig);
process.on('SIGINT', forward('SIGINT'));
process.on('SIGTERM', forward('SIGTERM'));
