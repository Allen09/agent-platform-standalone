import { NextResponse } from 'next/server';
import { mockExecutions } from '../../mock-data';
import type { ExecutionRecord } from '@/lib/types';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const execution = mockExecutions.find((e: ExecutionRecord) => e.execution_id === id);

  if (!execution) {
    return NextResponse.json(
      { code: 404, msg: '执行记录不存在', data: null },
      { status: 404 }
    );
  }

  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: execution,
  });
}

// 从指定执行记录重放
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await request.json();
  const execution = mockExecutions.find((e: ExecutionRecord) => e.execution_id === id);

  if (!execution) {
    return NextResponse.json(
      { code: 404, msg: '执行记录不存在', data: null },
      { status: 404 }
    );
  }

  const newExecutionId = `exec_${Date.now()}`;

  return NextResponse.json({
    code: 0,
    msg: '重放已启动',
    data: {
      execution_id: newExecutionId,
      status: 'running',
      started_at: new Date().toISOString(),
      inputs: body.inputs || execution.inputs,
    },
  });
}
