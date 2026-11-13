// 在 next build 之前清理 .next/standalone。
//
// 为什么需要：Next 16 的 cleanDistDir 用 readdirSync({ withFileTypes: true }) 遍历 .next，
// Windows 上 pnpm 生成的目录 Junction 在 Dirent 里 isDirectory() 为 false，
// Next 于是对 Junction 调用 unlinkSync，Windows 对目录重解析点执行 unlink 会返回 EPERM，
// 构建在 clean 阶段（编译之前）直接失败，报错形如：
//   EPERM: operation not permitted, unlink '...\.next\standalone\node_modules\...\lodash.isboolean'
// 每次失败的 Junction 不同，取决于遍历顺序，所以看起来像随机文件名。
//
// Node 的 fs.rm 用 lstat 判定类型（Junction 被当作目录 → rmdir），只删除链接本身、不删除目标，
// 因此这里先用 fs.rmSync 清掉 standalone，Next 自己的 clean 就不会再遇到 Junction。
import { existsSync, lstatSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = join(root, '.next', 'standalone');

if (!existsSync(target)) {
  process.exit(0);
}

const label = relative(root, target) || target;

function describe(p) {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return 'link';
    return st.isDirectory() ? 'dir' : 'file';
  } catch {
    return 'unknown';
  }
}

console.log(`[clean-standalone] removing ${label} (${describe(target)})`);

try {
  rmSync(target, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 200,
  });
} catch (err) {
  console.error('');
  console.error('================ clean-standalone failed ================');
  console.error(`目标：${target}`);
  console.error(`错误：${err && err.code ? err.code : 'UNKNOWN'} ${err && err.message ? err.message : err}`);
  console.error('');
  console.error('常见原因：standalone 服务正在从该目录运行（子进程 cwd + 已加载的原生模块被锁）。');
  console.error('处理方式：先停止服务，再重新执行构建；本脚本会自动清理，无需手动删目录。');
  console.error('  Linux/systemd: systemctl stop agent-platform');
  console.error('  Windows 前台:  Ctrl+C（或关闭运行 pnpm start 的窗口）');
  console.error('=========================================================');
  console.error('');
  process.exit(1);
}

console.log(`[clean-standalone] ${label} removed`);
