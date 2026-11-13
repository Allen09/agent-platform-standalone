import type { KernelContext } from '@/kernel/contracts';

/**
 * 形态 D（事件驱动）契约。
 *
 * 只描述治理语义：事件信封、订阅、反应意图、终止原因。
 * 业务词汇一律留在场景包，由 `react` / `apply` 注入。
 */

export type EventStatus =
  | 'pending'
  | 'claimed'
  | 'consumed'
  | 'skipped'
  | 'awaiting_approval'
  | 'dead';

export type EventReactorStopReason =
  | 'completed'
  | 'event_limit'
  | 'timeout'
  | 'dead_letter'
  | 'approval_pending'
  | 'denied'
  | 'failed';

/** 外部投递的事件信封 */
export interface EventEnvelope {
  /** 订阅键（必须已在 spec.subscriptions 中声明） */
  eventKey: string;
  /** 幂等键：同订阅下重复投递只产生一次动作 */
  idempotencyKey: string;
  /** 事件时间（ISO 字符串）；用于水位与乱序判定 */
  eventTime?: string;
  payload?: Record<string, unknown>;
}

/** 已落库、等待消费的事件 */
export interface KernelEventRecord {
  id: string;
  eventKey: string;
  idempotencyKey: string;
  eventTime: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
}

/**
 * 场景对单个事件的反应意图：
 *   - apply：执行一个有副作用的动作（可要求先经审批）；
 *   - skip：明确不处理（业务上不成立、重复但幂等键不同等）；
 *   - fail：本次处理失败（计入重试，超过 maxAttempts 进死信）。
 */
export type EventReactionIntent =
  | {
      action: 'apply';
      /** 动作名（写入审计，便于追责） */
      name: string;
      /** 是否必须经审批才能执行 */
      requiresApproval?: boolean;
      /** 已获批的审批单 id；未获批 / 不存在 → 内核拒绝并留痕 */
      approvalId?: string;
      /** 审批单提示语与超时（requiresApproval 且未带 approvalId 时使用） */
      prompt?: string;
      assigneeRule?: string;
      timeoutSeconds?: number;
      timeoutAction?: 'approve' | 'reject' | 'escalate';
    }
  | { action: 'skip'; reason: string }
  | { action: 'fail'; reason: string };

export interface EventReactorSpec {
  stepId: string;
  /** 允许消费的事件键白名单；未声明的事件在落库入口就被拒绝 */
  subscriptions: string[];
  /** 单次消费上限（只能收紧内核上限） */
  maxEvents?: number;
  maxDurationMs?: number;
  maxAttempts?: number;
  /** 逐事件决策 */
  react(
    ctx: KernelContext,
    args: { event: KernelEventRecord },
  ): Promise<EventReactionIntent>;
  /** 执行 apply 意图（业务副作用）；未提供时 apply 只记审计不产生副作用 */
  apply?(
    ctx: KernelContext,
    args: { event: KernelEventRecord; intent: Extract<EventReactionIntent, { action: 'apply' }> },
  ): Promise<unknown>;
}

export interface EventOutcomeRecord {
  id: string;
  eventKey: string;
  idempotencyKey: string;
  status: EventStatus;
  attempts: number;
  error: string | null;
}

export interface EventReactorResult {
  status: 'completed' | 'partial' | 'waiting_approval' | 'failed' | 'stopped';
  stopReason: EventReactorStopReason;
  durationMs: number;
  ingested: { accepted: number; duplicates: number; rejected: number };
  consumed: number;
  duplicates: number;
  skipped: number;
  failed: number;
  dead: number;
  awaitingApproval: number;
  approvalId: string | null;
  events: EventOutcomeRecord[];
}
