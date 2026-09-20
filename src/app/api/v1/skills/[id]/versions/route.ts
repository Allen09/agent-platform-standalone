import { NextResponse } from 'next/server';
import { mockVersions as mockSkillVersions } from '../../mock-data';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const versions = mockSkillVersions[id] || [];
  return NextResponse.json({ code: 0, msg: 'success', data: versions });
}

// 回滚到指定版本
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const body = await request.json();
  const versions = mockSkillVersions[id] || [];
  const targetVersion = versions.find((v: { version: string }) => v.version === body.version);
  
  if (!targetVersion) {
    return NextResponse.json(
      { code: 404, msg: '版本不存在', data: null },
      { status: 404 }
    );
  }
  
  return NextResponse.json({
    code: 0,
    msg: '回滚成功',
    data: {
      skill_id: id,
      rolled_back_to: body.version,
      current_version: body.version,
    },
  });
}
