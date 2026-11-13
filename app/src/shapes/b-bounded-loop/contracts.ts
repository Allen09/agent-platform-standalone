import type { KernelContext } from '@/kernel/contracts';

/**
 * 形态 B（有界自主循环）契约。
 *
 * 与形态 A 的区别只有一点：下一步做什么由场景在运行时决定（decide），
 * 但「能做多少步 / 调多少次工具 / 花多久 / 花多少预算」由内核侧强制兜住。
 */

/** 循环终止原因（每一种都必须是可解释、可入库的，不允许静默退出） */
export type BoundedLoopStopReason =
  | 'completed' // 场景决定收工
  | 'step_limit' // 触顶步数
  | 'tool_call_limit' // 触顶工具调用次数
  | 'timeout' // 触顶时间
  | 'budget_limit' // 触顶预算
  | 'no_progress' // 连续多轮拿到相同结果
  | 'loop_detected' // 连续重复同一动作（死循环）
  | 'denied' // 工具未声明/未授权、能力未声明、审批拒绝
  | 'approval_pending' // 停在审批等待态
  | 'failed'; // 其它失败

/** 循环预算。全部有默认值；场景只能收紧，不能把默认值放大到无界。 */
export interface BoundedLoopBudget {
  /** 最大轮次（默认 8） */
  maxSteps?: number;
  /** 最大工具调用次数（默认 20） */
  maxToolCalls?: number;
  /** 最大持续时间（默认 60_000ms） */
  maxDurationMs?: number;
  /** 最大预算单位（默认 100，每次工具调用消耗 manifest.tools[].cost） */
  maxCostUnits?: number;
  /** 连续相同动作签名达到该次数判定死循环（默认 3） */
  repeatThreshold?: number;
  /** 连续相同工具结果达到该次数判定无进展（默认 2） */
  maxNoProgressSteps?: number;
}

export interface BoundedTurnRecord {
  turn: number;
  action: 'tool' | 'code' | 'finish' | 'wait_approval' | 'fail' | 'stop';
  tool?: string | null;
  decision: 'allowed' | 'denied' | 'completed' | 'waiting_approval' | 'failed' | 'stopped';
  stopReason?: BoundedLoopStopReason | null;
  durationMs: number;
  argsDigest?: string | null;
  resultDigest?: string | null;
}

/** decide 能看到的循环状态（只读快照，避免场景直接改内核计数器） */
export interface BoundedLoopTurnState {
  /** 即将执行的是第几轮（从 1 开始） */
  turn: number;
  /** 上一轮工具输出；首轮为入口输入 */
  scratch: unknown;
  /** 已完成的轮次（不含本轮） */
  history: BoundedTurnRecord[];
}

/** action=code 时的受限代码执行请求（走内核 sandbox，即 code-exec） */
export interface BoundedCodeIntent {
  language: 'python' | 'javascript';
  source: string;
  /** 通过 stdin 传给程序（约定程序从 stdin 读 JSON） */
  input?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface BoundedActionIntent {
  action: 'tool' | 'code' | 'finish' | 'wait_approval' | 'fail';
  /** action=tool 时必填，必须是 manifest.tools 中声明的工具 */
  tool?: string;
  args?: Record<string, unknown>;
  /** action=code 时必填；需要场景声明 sandbox 能力 */
  code?: BoundedCodeIntent;
  /** action=finish 时的最终输出 */
  output?: unknown;
  /** action=wait_approval 时的审批说明与审批人规则 */
  prompt?: string;
  assigneeRule?: string;
  timeoutSeconds?: number;
  timeoutAction?: 'approve' | 'reject' | 'escalate';
  /** action=fail 时的原因 */
  reason?: string;
}

export type BoundedDecide = (
  ctx: KernelContext,
  state: BoundedLoopTurnState,
) => Promise<BoundedActionIntent>;

export interface BoundedLoopSpec {
  /** manifest 中的步骤 id（shape_b_sessions.step_id） */
  stepId: string;
  /** 每轮决策函数（场景实现，只能返回动作意图，不能直接调工具） */
  decide: BoundedDecide;
  budget?: BoundedLoopBudget;
  /** 每轮固定成本（默认 1） */
  stepCost?: number;
  /** 等待审批时的默认文案 / 审批人 / 超时策略 */
  prompt?: string;
  assigneeRule?: string;
  timeoutSeconds?: number;
  timeoutAction?: 'approve' | 'reject' | 'escalate';
}

export interface BoundedLoopResult {
  sessionId: string;
  status: 'completed' | 'waiting_approval' | 'failed' | 'stopped';
  stopReason: BoundedLoopStopReason;
  steps: number;
  toolCalls: number;
  costUnits: number;
  durationMs: number;
  output?: unknown;
  approvalId?: string;
  error?: string;
  turns: BoundedTurnRecord[];
}

export type BoundedLoopRunner = (
  ctx: KernelContext,
  spec: BoundedLoopSpec,
  input: Record<string, unknown>,
) => Promise<BoundedLoopResult>;
