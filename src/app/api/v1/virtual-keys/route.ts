import { NextResponse } from 'next/server';
import { mockVirtualKeys, getNextKeyId } from './mock-data';

// GET /api/v1/virtual-keys - 虚拟密钥列表
export async function GET() {
  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: mockVirtualKeys,
  });
}

// POST /api/v1/virtual-keys - 生成虚拟密钥
export async function POST(request: Request) {
  const body = await request.json();
  const newKey = {
    id: getNextKeyId(),
    key: `sk-proj-${Math.random().toString(36).slice(2, 10)}${Math.random().toString(36).slice(2, 10)}`,
    name: body.name,
    user_id: body.user_id,
    team_id: body.team_id,
    monthly_budget: body.monthly_budget || 1000,
    used_budget: 0,
    call_count: 0,
    enabled: true,
    created_at: new Date().toISOString(),
    expires_at: body.expires_at,
  };
  mockVirtualKeys.unshift(newKey);
  return NextResponse.json({ code: 0, msg: 'success', data: newKey });
}
