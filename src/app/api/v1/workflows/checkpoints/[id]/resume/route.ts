import { NextResponse } from 'next/server';
import { mockCheckpoints } from '../../../mock-data';
import type { Checkpoint } from '@/lib/types';

// 从检查点恢复执行
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await request.json();
  const checkpoint = mockCheckpoints.find((c: Checkpoint) => c.checkpoint_id === id);

  if (!checkpoint) {
    return NextResponse.json(
      { code: 404, msg: '检查点不存在', data: null },
      { status: 404 }
    );
  }

  const decision = body.decision || 'approved'; // approved / rejected

  if (decision === 'rejected') {
    return NextResponse.json({
      code: 0,
      msg: '已拒绝，工作流终止',
      data: { status: 'failed', reason: 'human_rejected' },
    });
  }

  return NextResponse.json({
    code: 0,
    msg: '已批准，工作流恢复执行',
    data: {
      status: 'running',
      checkpoint_id: id,
      decision,
      note: body.note || '',
      modified_inputs: body.modified_inputs || {},
    },
  });
}
