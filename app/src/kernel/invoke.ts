import type { KernelContext, ScenarioHandler, ScenarioPack } from './contracts';
import { KernelError } from './errors';

/**
 * 调用场景处理器并统一包一层 trace span（失败会记录 span_failed 后原样抛出）。
 *
 * 独立成文件是为了让「流程调度器」与「运行时」共用同一入口，避免循环依赖。
 */
export async function invokeHandler(
  ctx: KernelContext,
  pack: ScenarioPack,
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const handler: ScenarioHandler | undefined = pack.handlers[name];
  if (!handler) {
    throw new KernelError('HANDLER_NOT_FOUND', `处理器未注册：${name}`, {
      details: { scenarioKey: pack.manifest.key, handler: name },
    });
  }
  return ctx.trace.span(
    `handler.${name}`,
    { scenario: pack.manifest.key, instance_id: ctx.instanceId },
    () => handler(ctx, input),
  );
}
