import { NextRequest } from "next/server";
import { ensureAuthSchema, buildClearCookie } from "@/lib/auth";

export async function POST(_req: NextRequest) {
  await ensureAuthSchema();
  const body = JSON.stringify({ code: 0, msg: "success", data: { ok: true } });
  const response = new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  response.headers.append("Set-Cookie", buildClearCookie());
  return response;
}
