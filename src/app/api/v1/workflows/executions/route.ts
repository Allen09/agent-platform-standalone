import { NextResponse } from 'next/server';
import { mockExecutions } from '../mock-data';

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const page = Number(searchParams.get('page') || 1);
  const pageSize = Number(searchParams.get('page_size') || 20);

  const start = (page - 1) * pageSize;
  const list = mockExecutions.slice(start, start + pageSize);

  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: {
      list,
      total: mockExecutions.length,
      page,
      page_size: pageSize,
    },
  });
}

export async function POST(request: Request) {
  const body = await request.json();
  const executionId = `exec_${Date.now()}`;

  // 模拟启动执行
  return NextResponse.json({
    code: 0,
    msg: '执行已启动',
    data: {
      execution_id: executionId,
      status: 'running',
      started_at: new Date().toISOString(),
    },
  });
}
