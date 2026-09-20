import { NextResponse } from 'next/server';
import { mockAliases } from '../mock-data';

// PUT /api/v1/model-aliases/:id - 更新别名
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await request.json();
  const idx = mockAliases.findIndex((a) => a.id === id);
  if (idx === -1) {
    return NextResponse.json(
      { code: 404, msg: '别名不存在', data: null },
      { status: 404 }
    );
  }
  mockAliases[idx] = { ...mockAliases[idx], ...body };
  return NextResponse.json({ code: 0, msg: 'success', data: mockAliases[idx] });
}

// DELETE /api/v1/model-aliases/:id - 删除别名
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const idx = mockAliases.findIndex((a) => a.id === id);
  if (idx === -1) {
    return NextResponse.json(
      { code: 404, msg: '别名不存在', data: null },
      { status: 404 }
    );
  }
  mockAliases.splice(idx, 1);
  return NextResponse.json({ code: 0, msg: '删除成功', data: null });
}
