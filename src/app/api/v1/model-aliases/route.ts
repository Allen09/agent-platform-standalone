import { NextResponse } from 'next/server';
import { mockAliases, getNextAliasId } from './mock-data';
import type { ModelAlias } from '@/lib/types';

// GET /api/v1/model-aliases - 别名列表
export async function GET() {
  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: mockAliases,
  });
}

// POST /api/v1/model-aliases - 新增别名
export async function POST(request: Request) {
  const body = await request.json();
  const newAlias: ModelAlias = {
    id: getNextAliasId(),
    alias: body.alias,
    description: body.description || '',
    models: body.models || [],
    created_at: new Date().toISOString(),
  };
  mockAliases.unshift(newAlias);
  return NextResponse.json({ code: 0, msg: 'success', data: newAlias });
}
