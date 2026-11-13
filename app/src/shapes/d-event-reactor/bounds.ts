import type { EventReactorStopReason } from './contracts';

/**
 * 形态 D 的内核硬上限。场景传入的预算只能收紧，不能放大。
 * 事件驱动最容易失控的不是单次执行，而是「一次投递触发无限消费」。
 */
export const EVENT_REACTOR_CEILING = {
  maxEvents: 200,
  maxDurationMs: 60_000,
  maxAttempts: 5,
} as const;

export interface NormalizedEventBudget {
  maxEvents: number;
  maxDurationMs: number;
  maxAttempts: number;
}

function clamp(value: number | undefined, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ceiling;
  return Math.min(Math.floor(value), ceiling);
}

export function normalizeEventBudget(budget?: {
  maxEvents?: number;
  maxDurationMs?: number;
  maxAttempts?: number;
}): NormalizedEventBudget {
  return {
    maxEvents: clamp(budget?.maxEvents, EVENT_REACTOR_CEILING.maxEvents),
    maxDurationMs: clamp(budget?.maxDurationMs, EVENT_REACTOR_CEILING.maxDurationMs),
    maxAttempts: clamp(budget?.maxAttempts, EVENT_REACTOR_CEILING.maxAttempts),
  };
}

/**
 * 乱序判定：事件时间早于订阅水位即视为陈旧事件。
 * 水位为空时任何事件都不算陈旧（首次消费没有可比较的基准）。
 */
export function isStaleEvent(eventTime: string | Date, watermarkAt: string | Date | null): boolean {
  if (!watermarkAt) return false;
  const event = new Date(eventTime).getTime();
  const watermark = new Date(watermarkAt).getTime();
  if (Number.isNaN(event) || Number.isNaN(watermark)) return false;
  return event < watermark;
}

/** 终止原因 → 对外状态（失败与拒绝区分开，便于审批/告警分流） */
export function reactorStatus(
  stopReason: EventReactorStopReason,
  counts: { consumed: number; awaitingApproval: number; dead: number; denied: number },
): 'completed' | 'partial' | 'waiting_approval' | 'failed' | 'stopped' {
  // 死信优先于普通拒绝：事件已经进 dead 时对外应体现为死信（partial/failed），
  // 不能被同一个事件的 denied 计数降级；没有死信时才按拒绝处理。
  if (stopReason === 'dead_letter' || counts.dead > 0) {
    return counts.consumed > 0 ? 'partial' : 'failed';
  }
  // 拒绝优先于待审批：本次消费里出现越权/未审批动作时，不能对外表现为「只是在等审批」
  if (stopReason === 'denied' || counts.denied > 0) return 'failed';
  if (stopReason === 'approval_pending' || counts.awaitingApproval > 0) return 'waiting_approval';
  if (stopReason === 'event_limit' || stopReason === 'timeout') {
    return counts.consumed > 0 ? 'partial' : 'stopped';
  }
  if (stopReason === 'failed') return 'failed';
  return 'completed';
}
