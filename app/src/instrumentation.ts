/**
 * Next.js 启动钩子：进程启动时拉起工作流定时调度器。
 *
 * - 仅在 nodejs 运行时启用（edge runtime 无此能力）
 * - 跳过构建阶段（NEXT_PHASE=phase-production-build），避免 build 时误连数据库
 * - 调度器内部有 globalThis 单例守卫，重复调用安全
 */
export async function register() {
  // NEXT_RUNTIME 在 register 阶段可能尚未注入，仅在明确为 edge 时跳过
  const runtime = process.env.NEXT_RUNTIME;
  if (runtime && runtime !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  if (process.env.SCHEDULER_DISABLED === '1') return;

  const { initScheduler } = await import('./lib/scheduler');
  initScheduler();
}
