import { executeCode } from '@/lib/code-exec';
import type { PreflightOutcome, SandboxApi, SandboxResult } from '../contracts';

/**
 * 沙箱（包装现有 code-exec 受限执行）。
 *
 * K1 不做新隔离：沿用子进程 + env 白名单 + 超时/输出上限 + best-effort 断网/内存限制，
 * 并把「本环境实际具备哪些能力」原样透出（不美化）。
 *
 * 场景不关心：隔离怎么做、超时怎么杀进程。
 * 场景必须做：只提交声明语言内的脚本，并接受 stdout 必须是单个 JSON 对象的契约。
 *
 * preflight 与 tools.preflight 是同一实现：仿真逻辑由场景注册的预演处理器承载，
 * 这里只做入口转发，避免出现两套预演语义。
 */
export function createSandboxApi(
  preflight: (tool: string, params?: Record<string, unknown>) => Promise<PreflightOutcome>,
): SandboxApi {
  return {
    async run(input): Promise<SandboxResult> {
      const result = await executeCode({
        language: input.language,
        code: input.code,
        context: {},
        inputs: input.stdin ?? {},
        timeoutMs: input.timeoutMs,
      });
      if (result.ok) {
        return {
          ok: true,
          output: result.output,
          stdout: result.stdout,
          stderr: result.stderr,
          durationMs: result.durationMs,
        };
      }
      return {
        ok: false,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        errorCode: result.code,
        message: result.message,
      };
    },

    preflight(tool, params) {
      return preflight(tool, params);
    },
  };
}
