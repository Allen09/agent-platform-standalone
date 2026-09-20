import { NextResponse } from 'next/server';
import { mockModels } from '../mock-data';
import type { ModelConfig } from '@/lib/types';

// GET /api/v1/models/:id - 模型详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const model = mockModels.find((m) => m.id === id);
  if (!model) {
    return NextResponse.json(
      { code: 404, msg: '模型不存在', data: null },
      { status: 404 }
    );
  }
  return NextResponse.json({ code: 0, msg: 'success', data: model });
}

// PUT /api/v1/models/:id - 更新模型
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await request.json();
  const idx = mockModels.findIndex((m) => m.id === id);
  if (idx === -1) {
    return NextResponse.json(
      { code: 404, msg: '模型不存在', data: null },
      { status: 404 }
    );
  }

  const existing = mockModels[idx];
  const updated: ModelConfig = {
    ...existing,
    ...body,
    api_key: body.api_key
      ? `****${body.api_key.slice(-4)}`
      : existing.api_key,
    updated_at: new Date().toISOString(),
  };
  mockModels[idx] = updated;

  return NextResponse.json({ code: 0, msg: 'success', data: updated });
}

// DELETE /api/v1/models/:id - 删除模型
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const idx = mockModels.findIndex((m) => m.id === id);
  if (idx === -1) {
    return NextResponse.json(
      { code: 404, msg: '模型不存在', data: null },
      { status: 404 }
    );
  }
  mockModels.splice(idx, 1);
  return NextResponse.json({ code: 0, msg: '删除成功', data: null });
}
