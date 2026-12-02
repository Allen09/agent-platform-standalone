import type { ScenarioHandler, ScenarioManifest, ScenarioPack } from '@/kernel/contracts';
import { KernelError } from '@/kernel/errors';
import manifest from './manifest.json';

/** 画布工作流的准入场景 key（所有画布共用；图定义由运行时包按工作流替换） */
export const CANVAS_SCENARIO_KEY = 'canvas.workflow';
export const CANVAS_SCENARIO_VERSION = '1.0.1';
export const CANVAS_TABLE = 'scn_canvas_workflow_runs';

/**
 * 画布场景模板包（bootstrap 准入用）。
 *
 * 模板本身不执行任何业务图：真实执行时由 `workflows/:id/run` 生成运行时包
 * （同 key / 同版本，manifest 内是具体 workflow_id），内核的准入、版本闸门、
 * 租户隔离与并发闸门全部保持原样。
 */
export const CANVAS_PACK: ScenarioPack = {
  manifest: manifest as unknown as ScenarioManifest,
  handlers: {
    canvas_entry: async () => ({ status: 'ok' }),
  },
};

/** 运行时包：保留模板的 key/version，只替换 manifest 与处理器。 */
export function buildCanvasPack(runtimeManifest: ScenarioManifest, graph?: unknown): ScenarioPack {
  const handlers: Record<string, ScenarioHandler> = {
    canvas_entry: async () => ({ status: 'ok' }),
  };
  // 默认流程只引用形态 A，不需要额外处理器；若图声明了组合处理器，准入会明确报 HANDLER_NOT_FOUND。
  const tools = Object.fromEntries(
    (runtimeManifest.tools ?? []).map((tool) => [
      tool.name,
      async () => {
        throw new KernelError('TOOL_NOT_AUTHORIZED', `画布工具未注册内核处理器：${tool.name}`, {
          details: { tool: tool.name },
        });
      },
    ]),
  );
  return { manifest: runtimeManifest, handlers, tools, graph };
}
