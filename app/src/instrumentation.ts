/**
 * Next.js 启动钩子：进程启动时拉起工作流定时调度器。
 *
 * - 仅在 nodejs 运行时启用（edge runtime 无此能力）
 * - 跳过构建阶段（NEXT_PHASE=phase-production-build），避免 build 时误连数据库
 * - 调度器内部有 globalThis 单例守卫，重复调用安全
 * - 启动时只动态加载调度器；文件能力由调度器通过本地接口预热注册，
 *   或由任意 node 路由首次访问时注册（这里不能静态/动态引入 node-only 模块，
 *   否则 instrumentation 的 edge 编译链会报 UnhandledSchemeError）
 * - 文件清理任务仍由文件路由首次访问时拉起
 */
export async function register() {
  // NEXT_RUNTIME 由 Next 构建时注入（nodejs / edge）。
  // 必须用「块级 if」包住动态 import：edge 编译时条件为常量 false，webpack 才会连同
  // 该 import 一起裁剪；写成 `if (=== 'edge') return;` 的提前返回不会被裁剪，
  // edge bundle 仍会解析整条 node-only 依赖链并报 UnhandledSchemeError（如 node:crypto）。
  if (process.env.NEXT_RUNTIME !== 'edge') {
    if (process.env.NEXT_PHASE === 'phase-production-build') return;

    if (process.env.SCHEDULER_DISABLED === '1') return;
    const { initScheduler } = await import('./lib/scheduler');
    initScheduler();
  }
}
