import { NextResponse } from 'next/server';
import { mockTools } from '../mock-data';

// GET /api/v1/mcp/tools - 工具列表
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const keyword = searchParams.get('keyword') || '';
  const source = searchParams.get('source') || '';
  const visibility = searchParams.get('visibility') || '';
  const status = searchParams.get('status') || '';

  let filtered = [...mockTools];

  if (keyword) {
    const kw = keyword.toLowerCase();
    filtered = filtered.filter(
      (t) =>
        t.name.toLowerCase().includes(kw) ||
        t.description.toLowerCase().includes(kw)
    );
  }
  if (source) {
    filtered = filtered.filter((t) => t.source_service === source);
  }
  if (visibility) {
    filtered = filtered.filter((t) => t.visibility === visibility);
  }
  if (status) {
    filtered = filtered.filter((t) => t.status === status);
  }

  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: filtered,
  });
}
