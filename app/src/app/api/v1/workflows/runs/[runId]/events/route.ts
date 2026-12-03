import {
  getRunEventHistory,
  onWorkflowEvent,
  isRunFinished,
} from '../../../workflow-events';
import type { WorkflowRunEvent } from '../../../workflow-events';
import { queryDb } from '@/lib/db';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/v1/workflows/runs/:runId/events - SSE 订阅工作流执行事件
export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  const { runId } = await params;

  // 先看 run 是否已结束（通过历史事件判断）
  let history = getRunEventHistory(runId);
  const alreadyFinished = isRunFinished(runId);

  // 如果历史为空且 run 未结束，从 DB 恢复 waiting_human 状态（进程重启/HMR 后内存丢失）
  if (history.length === 0 && !alreadyFinished) {
    const synthetic = await buildSyntheticHistory(runId);
    if (synthetic.length > 0) {
      history = synthetic;
    }
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      // 发送心跳
      const heartbeat = setInterval(() => {
        controller.enqueue(encoder.encode(': ping\n\n'));
      }, 15000);

      // 先重放历史事件
      for (const event of history) {
        controller.enqueue(
          encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
        );
      }

      // 如果已结束，立即关闭
      if (alreadyFinished) {
        clearInterval(heartbeat);
        controller.enqueue(encoder.encode('event: stream_end\ndata: {"reason":"already_finished"}\n\n'));
        controller.close();
        return;
      }

      // 订阅新事件
      const listener = (event: WorkflowRunEvent) => {
        controller.enqueue(
          encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
        );
        // run 结束则关闭连接
        if (event.type === 'run_completed' || event.type === 'run_failed') {
          clearInterval(heartbeat);
          setTimeout(() => {
            try {
              controller.enqueue(encoder.encode('event: stream_end\ndata: {"reason":"finished"}\n\n'));
              controller.close();
            } catch {
              // ignore
            }
          }, 100);
        }
      };

      const unsubscribe = onWorkflowEvent(runId, listener);

      // 兜底：2 分钟强制关闭（防止连接泄漏）
      const timeout = setTimeout(() => {
        clearInterval(heartbeat);
        try {
          controller.enqueue(encoder.encode('event: stream_end\ndata: {"reason":"timeout"}\n\n'));
          controller.close();
        } catch {
          // ignore
        }
        unsubscribe();
      }, 120000);

      // 客户端断开时清理
      const cleanup = () => {
        clearInterval(heartbeat);
        clearTimeout(timeout);
        unsubscribe();
      };

      // 用 abort 检测客户端断开
      if (request.signal) {
        request.signal.addEventListener('abort', cleanup);
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

/**
 * 从 DB 合成历史事件（进程重启导致内存事件丢失时的兜底）
 * 当前仅合成 waiting_human 场景：按顺序回放所有已完成节点 + human_waiting 事件
 */
async function buildSyntheticHistory(runId: string): Promise<WorkflowRunEvent[]> {
  try {
    const runRes = await queryDb('SELECT * FROM workflow_runs WHERE id = $1', [runId]);
    if (runRes.rows.length === 0) return [];
    const run = (runRes.rows as Record<string, unknown>[])[0];
    if (run.status !== 'waiting_human') return [];

    const nodesRes = await queryDb(
      `SELECT * FROM workflow_node_runs WHERE run_id = $1 ORDER BY started_at ASC`,
      [runId],
    );
    const nodeRuns = nodesRes.rows as Record<string, unknown>[];
    const events: WorkflowRunEvent[] = [];

    // 合成 run_started
    events.push({
      type: 'run_started',
      run_id: runId,
      timestamp: run.started_at ? new Date(run.started_at as string).getTime() : Date.now(),
    });

    // 合成每个已完成节点的 node_started + node_completed
    for (const nr of nodeRuns) {
      if (nr.status === 'success') {
        events.push({
          type: 'node_started',
          run_id: runId,
          node_id: nr.node_id as string,
          node_type: nr.node_type as string,
          iteration: nr.iteration ?? undefined,
          timestamp: nr.started_at ? new Date(nr.started_at as string).getTime() : Date.now(),
        });
        events.push({
          type: 'node_completed',
          run_id: runId,
          node_id: nr.node_id as string,
          node_type: nr.node_type as string,
          output: nr.output,
          duration_ms: nr.duration_ms as number | undefined,
          iteration: nr.iteration ?? undefined,
          timestamp: nr.finished_at ? new Date(nr.finished_at as string).getTime() : Date.now(),
        });
      } else if (nr.status === 'waiting_human') {
        // 当前挂起的 human 节点
        events.push({
          type: 'node_started',
          run_id: runId,
          node_id: nr.node_id as string,
          node_type: 'human',
          timestamp: nr.started_at ? new Date(nr.started_at as string).getTime() : Date.now(),
        });
        const input = (nr.input || {}) as Record<string, unknown>;
        // 从最新检查点提取当前变量（顶层非 . 非对象的键视为变量）
        const currentVariables: Record<string, unknown> = {};
        const ckptRes = await queryDb(
          `SELECT state_json FROM workflow_checkpoints WHERE run_id = $1 AND node_id = $2 LIMIT 1`,
          [runId, nr.node_id],
        );
        if (ckptRes.rows.length > 0) {
          const state = (ckptRes.rows as Record<string, unknown>[])[0].state_json as Record<string, unknown> | undefined;
          if (state) {
            for (const [k, v] of Object.entries(state)) {
              if (!k.includes('.') && typeof v !== 'object' && v !== null) {
                currentVariables[k] = v;
              }
            }
          }
        }
        events.push({
          type: 'human_waiting',
          run_id: runId,
          node_id: nr.node_id as string,
          node_type: 'human',
          approval_prompt: (input.approval_prompt as string) || '请审批',
          approval_mode: (input.approval_mode as string) || 'approve_reject',
          modify_schema: (input.modify_schema as string[]) || [],
          on_reject: (input.on_reject as string) || 'abort',
          current_variables: currentVariables,
          timestamp: Date.now(),
        });
      }
    }

    return events;
  } catch (err) {
    console.error('[buildSyntheticHistory] error:', err);
    return [];
  }
}
