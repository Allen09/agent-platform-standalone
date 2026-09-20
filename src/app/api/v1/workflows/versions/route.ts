import { NextResponse } from 'next/server';
import { mockVersions } from '../mock-data';

export async function GET() {
  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: mockVersions,
  });
}

export async function POST(request: Request) {
  const body = await request.json();
  const newVersion = {
    version_id: `v_${Date.now()}`,
    version: body.version || '0.0.1',
    workflow_id: body.workflow_id || 'wf-default',
    name: body.name || '新版本',
    change_summary: body.change_summary || '',
    author: body.author || 'admin',
    nodes: body.nodes || [],
    edges: body.edges || [],
    created_at: new Date().toISOString(),
  };
  mockVersions.unshift(newVersion);

  return NextResponse.json({
    code: 0,
    msg: '版本保存成功',
    data: newVersion,
  });
}
