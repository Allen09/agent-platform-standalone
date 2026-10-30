import { EventEmitter } from 'node:events';

/**
 * Workflow 执行事件总线（进程内）
 * - 用于 SSE 实时推送节点执行状态
 * - 每个 run_id 独立维护事件历史，晚连接的客户端可回放
 */

export interface WorkflowRunEvent {
  type:
    | 'run_started'
    | 'node_started'
    | 'node_completed'
    | 'node_failed'
    | 'llm_chunk'
    | 'run_completed'
    | 'run_failed'
    | 'human_waiting'
    | 'human_resolved';
  run_id: string;
  [key: string]: unknown;
}

const bus = new EventEmitter();
bus.setMaxListeners(100); // 同一 run 最多 100 个订阅者

// 按 run_id 缓存事件历史（按顺序），供晚连接客户端回放
const eventHistory = new Map<string, WorkflowRunEvent[]>();

// run 终态缓存（成功/失败），快速判断是否已结束
const runFinalStatus = new Map<string, { status: 'success' | 'failed'; final?: unknown; error?: string; duration_ms?: number }>();

const MAX_HISTORY_PER_RUN = 2000; // 单个 run 最多缓存事件数
const MAX_RUNS = 500; // 最多缓存 run 数

function evictIfNeeded() {
  if (eventHistory.size > MAX_RUNS) {
    // 删除最早的 50 个
    const keys = Array.from(eventHistory.keys()).slice(0, 50);
    for (const k of keys) {
      eventHistory.delete(k);
      runFinalStatus.delete(k);
    }
  }
}

export function emitWorkflowEvent(event: WorkflowRunEvent): void {
  const { run_id } = event;
  if (!run_id) return;

  // 记录历史
  let history = eventHistory.get(run_id);
  if (!history) {
    history = [];
    eventHistory.set(run_id, history);
    evictIfNeeded();
  }
  history.push(event);
  if (history.length > MAX_HISTORY_PER_RUN) {
    history.shift();
  }

  // 终态记录
  if (event.type === 'run_completed') {
    runFinalStatus.set(run_id, {
      status: 'success',
      final: event.final_output,
      duration_ms: event.duration_ms as number,
    });
  } else if (event.type === 'run_failed') {
    runFinalStatus.set(run_id, {
      status: 'failed',
      error: event.error_message as string,
      duration_ms: event.duration_ms as number,
    });
  }

  // 发射事件
  bus.emit(run_id, event);
}

export function getRunEventHistory(runId: string): WorkflowRunEvent[] {
  return eventHistory.get(runId) || [];
}

export function getRunFinalStatus(runId: string): { status: 'success' | 'failed'; final?: unknown; error?: string; duration_ms?: number } | null {
  return runFinalStatus.get(runId) || null;
}

export function isRunFinished(runId: string): boolean {
  return runFinalStatus.has(runId);
}

export function onWorkflowEvent(runId: string, listener: (event: WorkflowRunEvent) => void): () => void {
  bus.on(runId, listener);
  return () => {
    bus.off(runId, listener);
  };
}
