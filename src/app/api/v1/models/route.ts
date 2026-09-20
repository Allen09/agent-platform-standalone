import { NextResponse } from 'next/server';
import { mockModels, getNextModelId, providerLabels } from './mock-data';
import type { ModelConfig, ModelProvider, PaginatedResponse } from '@/lib/types';

// GET /api/v1/models - 模型列表
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const page = parseInt(searchParams.get('page') || '1');
  const page_size = parseInt(searchParams.get('page_size') || '20');
  const keyword = searchParams.get('keyword') || '';
  const provider = searchParams.get('provider') || '';
  const status = searchParams.get('status') || '';
  const sort_by = searchParams.get('sort_by') || 'created_at';
  const sort_order = searchParams.get('sort_order') || 'desc';

  let filtered = [...mockModels];

  if (keyword) {
    const kw = keyword.toLowerCase();
    filtered = filtered.filter(
      (m) =>
        m.name.toLowerCase().includes(kw) ||
        m.model_name.toLowerCase().includes(kw)
    );
  }
  if (provider) {
    filtered = filtered.filter((m) => m.provider === provider);
  }
  if (status === 'enabled') {
    filtered = filtered.filter((m) => m.enabled);
  } else if (status === 'disabled') {
    filtered = filtered.filter((m) => !m.enabled);
  }

  filtered.sort((a, b) => {
    const aRec = a as unknown as Record<string, unknown>;
    const bRec = b as unknown as Record<string, unknown>;
    let aVal: number = sort_by in aRec ? Number(aRec[sort_by] ?? 0) : 0;
    let bVal: number = sort_by in bRec ? Number(bRec[sort_by] ?? 0) : 0;
    if (typeof aRec[sort_by] === 'string') {
      aVal = new Date(aRec[sort_by] as string).getTime();
      bVal = new Date(bRec[sort_by] as string).getTime();
    }
    return sort_order === 'asc' ? aVal - bVal : bVal - aVal;
  });

  const total = filtered.length;
  const start = (page - 1) * page_size;
  const list = filtered.slice(start, start + page_size);

  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: { list, total, page, page_size } as PaginatedResponse<ModelConfig>,
  });
}

// POST /api/v1/models - 新增模型
export async function POST(request: Request) {
  const body = await request.json();
  const newModel: ModelConfig = {
    id: getNextModelId(),
    name: body.name,
    provider: body.provider as ModelProvider,
    model_name: body.model_name,
    api_base: body.api_base,
    api_key: `****${body.api_key.slice(-4)}`,
    api_key_masked: true,
    connect_timeout: body.connect_timeout || 30000,
    read_timeout: body.read_timeout || 60000,
    max_retries: body.max_retries ?? 3,
    retry_interval: body.retry_interval || 1000,
    backoff_algorithm: body.backoff_algorithm || 'exponential',
    input_price_per_million: body.input_price_per_million || 0,
    output_price_per_million: body.output_price_per_million || 0,
    enabled: body.enabled ?? true,
    today_calls: 0,
    today_cost: 0,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  mockModels.unshift(newModel);

  return NextResponse.json({
    code: 0,
    msg: 'success',
    data: newModel,
  });
}
