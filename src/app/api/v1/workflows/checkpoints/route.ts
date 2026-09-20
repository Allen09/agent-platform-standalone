import { NextResponse } from 'next/server';
import { mockCheckpoints } from '../mock-data';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const threadId = searchParams.get('thread_id');

  const checkpoints = threadId
    ? mockCheckpoints.filter((c) => c.thread_id === threadId)
    : mockCheckpoints;

  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: checkpoints,
  });
}

export async function POST(request: Request) {
  const body = await request.json();
  const checkpoint = {
    checkpoint_id: `cp_${Date.now()}`,
    run_id: body.run_id,
    thread_id: body.thread_id || `thread_${Date.now()}`,
    node_id: body.node_id,
    state: body.state || {},
    node_outputs: body.node_outputs || {},
    pending_node_ids: body.pending_node_ids || [],
    created_at: new Date().toISOString(),
  };

  mockCheckpoints.unshift(checkpoint);

  return NextResponse.json({
    code: 0,
    msg: '检查点已保存',
    data: checkpoint,
  });
}
