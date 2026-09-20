import { NextResponse } from 'next/server';
import { mockSkills, mockVersions } from '../mock-data';

// GET /api/v1/skills/:id - 技能详情
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const skill = mockSkills.find((s) => s.id === id);
  if (!skill) {
    return NextResponse.json(
      { code: 404, msg: '技能不存在', data: null },
      { status: 404 }
    );
  }
  return NextResponse.json({ code: 0, msg: 'success', data: skill });
}

// PUT /api/v1/skills/:id - 更新技能
export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await request.json();
  const idx = mockSkills.findIndex((s) => s.id === id);
  if (idx === -1) {
    return NextResponse.json(
      { code: 404, msg: '技能不存在', data: null },
      { status: 404 }
    );
  }
  mockSkills[idx] = {
    ...mockSkills[idx],
    ...body,
    last_modified: new Date().toISOString(),
  };
  return NextResponse.json({ code: 0, msg: 'success', data: mockSkills[idx] });
}

// DELETE /api/v1/skills/:id - 删除技能
export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const idx = mockSkills.findIndex((s) => s.id === id);
  if (idx === -1) {
    return NextResponse.json(
      { code: 404, msg: '技能不存在', data: null },
      { status: 404 }
    );
  }
  // 检查引用关系（模拟）
  const referencedBy = ['workflow-001', 'agent-003'];
  if (referencedBy.length > 0) {
    return NextResponse.json(
      {
        code: 400,
        msg: `该技能被 ${referencedBy.length} 个对象引用，无法删除`,
        data: { referenced_by: referencedBy },
      },
      { status: 400 }
    );
  }
  mockSkills.splice(idx, 1);
  return NextResponse.json({ code: 0, msg: '删除成功', data: null });
}

// GET /api/v1/skills/:id/versions - 版本历史
export async function GET_VERSIONS(id: string) {
  const versions = mockVersions[id] || [];
  return NextResponse.json({ code: 0, msg: 'success', data: versions });
}
