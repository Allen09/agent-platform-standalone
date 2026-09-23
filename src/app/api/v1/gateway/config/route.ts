import { NextResponse } from "next/server";
import { getGatewayConfig } from "@/lib/litellm";
import { apiSuccess } from "@/lib/db";

export const runtime = 'nodejs';

// GET /api/v1/gateway/config - 返回非敏感网关配置信息，用于调试地址是否生效
// 注意：不返回 master key、不返回完整 URL，只返回主机名和是否设置
export async function GET() {
  const config = await getGatewayConfig();
  return NextResponse.json(apiSuccess({
    base_url_host: config.baseUrlHost,
    base_url_source: config.baseUrlSource,
    base_url_set: config.baseUrlSet,
    base_url_len: config.baseUrlLen,
    master_key_set: config.masterKeySet,
  }));
}
