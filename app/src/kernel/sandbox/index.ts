import { executeCode, type SandboxAuditEvent } from '@/lib/code-exec';
import type { PreflightOutcome, SandboxApi, SandboxResult } from '../contracts';

export interface SandboxApiOptions {
  /**
   * 沙箱审计钩子：资源超限 / worker 崩溃 / worker 硬超时 / 降级等事件写入内核审计账本。
   * 不传时保持原行为（只返回结构化结果），调用点无需改动。
   */
  audit?: (event: SandboxAuditEvent) => void | Promise<void>;
}

/**
 * 沙箱（包装现有 code-exec 受限执行）。
 *
 * 执行已从主进程拆到独立 worker 进程：
 * - worker 内创建 cgroup v2 子组，强制 memory.max / cpu.max / pids.max；
 * - 超限会在 worker 侧杀掉脚本进程，并按 memory / pids / cpu 分类回传；
 * - worker 崩溃或被看门狗硬超时杀掉时只返回结构化失败，主进程不受影响；
 * - 宿主机无 cgroup 时降级为现有逻辑限制（超时杀进程 / 输出上限 / 静态检查 / ulimit），
 *   能力矩阵与 degraded 字段如实标注并输出告警。
 *
 * 场景不关心：隔离怎么做、超时怎么杀进程、worker 如何回收。
 * 场景必须做：只提交声明语言内的脚本，并接受 stdout 必须是单个 JSON 对象的契约。
 *
 * preflight 与 tools.preflight 是同一实现：仿真逻辑由场景注册的预演处理器承载，
 * 这里只做入口转发，避免出现两套预演语义。
 */
export function createSandboxApi(
  preflight: (tool: string, params?: Record<string, unknown>) => Promise<PreflightOutcome>,
  options: SandboxApiOptions = {},
): SandboxApi {
  return {
    async run(input): Promise<SandboxResult> {
      const result = await executeCode(
        {
          language: input.language,
          code: input.code,
          context: {},
          inputs: input.stdin ?? {},
          timeoutMs: input.timeoutMs,
        },
        { onAudit: options.audit },
      );
      if (result.ok) {
        return {
          ok: true,
          output: result.output,
          stdout: result.stdout,
          stderr: result.stderr,
          durationMs: result.durationMs,
          worker: result.worker,
        };
      }
      return {
        ok: false,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        errorCode: result.code,
        message: result.message,
        resourceLimit: result.resourceLimit,
        worker: result.worker,
      };
    },

    preflight(tool, params) {
      return preflight(tool, params);
    },
  };
}
