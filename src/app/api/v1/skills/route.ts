import { NextResponse } from 'next/server';
import { mockSkills, getNextSkillId } from './mock-data';
import type { Skill, SkillStatus } from '@/lib/types';

// GET /api/v1/skills - 技能列表
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const page_size = parseInt(searchParams.get('page_size') || '20');
  const keyword = searchParams.get('keyword') || '';
  const category = searchParams.get('category') || '';
  const tags = searchParams.get('tags') || '';
  const status = searchParams.get('status') || '';

  let filtered = [...mockSkills];

  if (keyword) {
    const kw = keyword.toLowerCase();
    filtered = filtered.filter(
      (s) =>
        s.name.toLowerCase().includes(kw) ||
        s.description.toLowerCase().includes(kw)
    );
  }
  if (category) {
    filtered = filtered.filter((s) => s.category === category);
  }
  if (tags) {
    const tagList = tags.split(',').filter(Boolean);
    filtered = filtered.filter((s) =>
      tagList.some((t) => s.tags.includes(t))
    );
  }
  if (status) {
    filtered = filtered.filter((s) => s.status === status);
  }

  filtered.sort(
    (a, b) => new Date(b.last_modified).getTime() - new Date(a.last_modified).getTime()
  );

  const total = filtered.length;
  const start = (page - 1) * page_size;
  const list = filtered.slice(start, start + page_size);

  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: { list, total, page, page_size },
  });
}

// POST /api/v1/skills - 新增技能
export async function POST(request: Request) {
  const body = await request.json();
  const newSkill: Skill = {
    id: getNextSkillId(),
    name: body.name,
    description: body.description,
    version: '0.1.0',
    category: body.category || 'development',
    tags: body.tags || [],
    author: body.author || 'current-user',
    status: 'draft' as SkillStatus,
    content: body.content || `# ${body.name}\n\n请在此编写技能内容...\n`,
    last_modified: new Date().toISOString(),
    references: [],
    scripts: [],
    assets: [],
  };
  mockSkills.unshift(newSkill);

  return NextResponse.json({ code: 0, msg: 'success', data: newSkill });
}
