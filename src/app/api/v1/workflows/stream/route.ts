import { NextResponse } from 'next/server';

// SSE 流式执行事件推送（桩实现）
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const runId = searchParams.get('run_id') || `run_${Date.now()}`;

  // 模拟事件流
  const encoder = new TextEncoder();
  const events = [
    { event_type: 'workflow_started', run_id: runId, timestamp: Date.now() },
    { event_type: 'node_started', run_id: runId, node_id: 'start_1', timestamp: Date.now() + 100 },
    { event_type: 'node_finished', run_id: runId, node_id: 'start_1', output: { query: '你好' }, duration_ms: 10, timestamp: Date.now() + 110 },
    { event_type: 'node_started', run_id: runId, node_id: 'llm_1', timestamp: Date.now() + 200 },
  ];

  const stream = new ReadableStream({
    async start(controller) {
      // 发送初始事件
      controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(events[0])}\n\n`));
      await new Promise((r) => setTimeout(r, 200));
      controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(events[1])}\n\n`));
      await new Promise((r) => setTimeout(r, 100));
      controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(events[2])}\n\n`));
      await new Promise((r) => setTimeout(r, 200));
      controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(events[3])}\n\n`));

      // 模拟流式 LLM 输出
      const chunks = ['你', '好，', '我是', 'AI', '助手，', '很高兴', '为你', '服务！'];
      for (const chunk of chunks) {
        const evt = {
          event_type: 'node_stream',
          run_id: runId,
          node_id: 'llm_1',
          chunk,
          timestamp: Date.now(),
        };
        controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(evt)}\n\n`));
        await new Promise((r) => setTimeout(r, 100));
      }

      // 完成
      const finishedEvt = {
        event_type: 'node_finished',
        run_id: runId,
        node_id: 'llm_1',
        output: { output: '你好，我是AI助手，很高兴为你服务！' },
        duration_ms: 1200,
        timestamp: Date.now(),
      };
      controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(finishedEvt)}\n\n`));
      await new Promise((r) => setTimeout(r, 100));

      const wfFinished = {
        event_type: 'workflow_finished',
        run_id: runId,
        timestamp: Date.now(),
      };
      controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(wfFinished)}\n\n`));
      controller.close();
    },
  });

  return new NextResponse(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  });
}
