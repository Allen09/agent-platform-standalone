// 将 Next standalone 产物补齐为可独立运行的部署包：
//   .next/standalone/server.js          （Next 生成的服务器）
//   .next/standalone/.next/static  <=   .next/static
//   .next/standalone/public        <=   public
// 跨平台（Windows / macOS / Linux），仅使用 Node 内置 fs，无额外依赖。
import { existsSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const standaloneDir = resolve(root, '.next/standalone');
const serverJs = resolve(standaloneDir, 'server.js');

if (!existsSync(serverJs)) {
  console.error('[postbuild] 未找到 .next/standalone/server.js。请确认 next.config 已设置 output: "standalone" 且 build 成功。');
  process.exit(1);
}

const copies = [
  { from: resolve(root, '.next/static'), to: resolve(standaloneDir, '.next/static'), name: 'static' },
  { from: resolve(root, 'public'), to: resolve(standaloneDir, 'public'), name: 'public' },
];

for (const { from, to, name } of copies) {
  if (!existsSync(from)) {
    // public 目录可能不存在，创建空目录即可；static 由 build 产生应存在
    if (name === 'public') {
      mkdirSync(to, { recursive: true });
      console.log(`[postbuild] public 目录不存在，已创建空目录: ${to}`);
      continue;
    }
    console.warn(`[postbuild] 源目录不存在，跳过: ${from}`);
    continue;
  }
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { recursive: true, force: true });
  cpSync(from, to, { recursive: true });
  console.log(`[postbuild] 已复制 ${name} -> ${to}`);
}

console.log('[postbuild] standalone 部署包已就绪，可用: node .next/standalone/server.js');
