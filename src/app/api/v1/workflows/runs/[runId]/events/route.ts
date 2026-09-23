import {
  getRunEventHistory,
  onWorkflowEvent,
  isRunFinished,
} from '../../../workflow-events';
import type { WorkflowRunEvent } from '../../../workflow-events';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// GET /api/v1/workflows/runs/:runId/events - SSE 订阅工作流执行事件
export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  const { runId } = await params;

  // 先看 run 是否已结束（通过历史事件判断）
  const history = getRunEventHistory(runId);
  const alreadyFinished = isRunFinished(runId);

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
