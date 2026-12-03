import { NextRequest, NextResponse } from "next/server";
import { isAdminPage } from "@/lib/admin-pages";

// ========== 页面白名单 ==========
const PUBLIC_PAGES = ["/login", "/change-password"];

// ========== API 白名单 ==========
const PUBLIC_APIS = [
  "/api/v1/auth/login",
  "/api/v1/auth/logout",
  // 对外 Agent 调用端点：使用独立 API Key 鉴权（不信任平台 cookie）
  "/api/v1/external",
  // 内部文件能力预热端点：仅注册进程内能力并返回状态，不含业务数据
  "/api/v1/internal/file-capabilities",
  // 健康/就绪探针：供容器与负载均衡器调用，不含租户数据
  "/api/v1/health",
];

// 内部审计落库路由（Edge middleware 无法直接写库，通过 rewrite 到该路由完成 403 审计）
const INTERNAL_AUDIT_PATH = "/api/v1/internal/audit-denied";

// ========== 需要 admin 角色的 API 路径（写操作） ==========
// users / audit-logs / monitor 所有操作 admin-only；diagnostics 需登录+admin（生产另需 token）
// model-aliases 为全局别名配置：读登录即可，写操作 ADMIN_WRITE_API_PATHS 限定 admin
const ADMIN_API_PATHS = [
  "/api/v1/users",
  "/api/v1/audit-logs",
  "/api/v1/monitor",
  "/api/v1/internal/diagnostics",
];
const ADMIN_WRITE_API_PATHS: string[] = ["/api/v1/model-aliases", "/api/v1/virtual-keys"];

// ========== 写操作但仅需登录（不限制角色）的自助接口 ==========
const LOGIN_ONLY_WRITE_PATHS = ["/api/v1/auth/change-password"];

// ========== 角色判定下放给路由的写接口 ==========
// 审批路由内部对 viewer 有独立判定：内核审批路径会写 approval.denied 审计后返回 403。
// 若在中间件提前拦截，内核侧拿不到请求，越权审批就只剩一层留痕。
const ROLE_DELEGATED_WRITE_PATHS = [/^\/api\/v1\/workflows\/runs\/[^/]+\/approve$/];

// 质量管理员（quality_admin）可对质量闭环路径执行写操作，具体能力由路由内守卫复核。
// 其它角色仍按既有 roleRank 拦截，不放宽。
const QUALITY_ADMIN_WRITE_PATHS = [/^\/api\/v1\/kernel\/quality(\/|$)/];

// ========== 写操作方法 ==========
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

const ROLE_RANK: Record<string, number> = {
  admin: 3,
  member: 2,
  viewer: 1,
};

function roleAtLeast(userRole: string, required: string): boolean {
  return (ROLE_RANK[userRole] || 0) >= (ROLE_RANK[required] || 99);
}

interface SessionPayload {
  uid: string;
  role: string;
  status: string;
  exp: number;
  iat: number;
  must_change_password?: boolean;
}

async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  const secret = process.env.AUTH_SECRET;
  if (!secret) return null;

  const dotIdx = token.indexOf(".");
  if (dotIdx < 0) return null;
  const payloadB64 = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );

    const sigBuf = await crypto.subtle.sign(
      "HMAC",
      key,
      new TextEncoder().encode(payloadB64)
    );
    const expectedHex = Array.from(new Uint8Array(sigBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    if (expectedHex.toLowerCase() !== sigHex.toLowerCase()) return null;

    const padded = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const payload = JSON.parse(atob(padded + "=".repeat(padLen)));
    if (payload.exp && payload.exp < Date.now()) return null;
    if (!payload.uid) return null;
    return {
      uid: String(payload.uid),
      role: String(payload.role || "viewer"),
      status: String(payload.status || "active"),
      must_change_password: Boolean(payload.must_change_password),
      exp: Number(payload.exp || 0),
      iat: Number(payload.iat || 0),
    };
  } catch {
    return null;
  }
}

function extractToken(req: NextRequest): string | null {
  const cookieHeader = req.headers.get("cookie") || "";
  const match = cookieHeader.match(/(?:^|;\s*)platform_session=([^;]+)/);
  return match ? match[1] : null;
}

/**
 * 把任意字符串编码为纯 ASCII（百分号编码），用于安全地放入 HTTP 请求头。
 * 内部审计路由用 decodeURIComponent 还原。
 */
function asciiEncode(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e) {
      out += ch;
    } else {
      out += encodeURIComponent(ch);
    }
  }
  return out;
}

/**
 * 返回 403 并同时异步记录审计。
 *
 * Edge Runtime 无法使用 node-postgres：这里把请求 rewrite 到内部审计路由，
 * 由该路由完成落库并返回 403，对调用方完全透明。审计信息通过请求头传递
 * （值统一做 ASCII 百分号编码，避免非 Latin-1 字符导致 ByteString 异常）。
 */
function forbiddenWithAudit(
  req: NextRequest,
  payload: SessionPayload,
  reason: string,
): NextResponse {
  const url = req.nextUrl.clone();
  url.pathname = INTERNAL_AUDIT_PATH;
  url.search = "";

  const headers = new Headers(req.headers);
  headers.set("x-audit-actor-id", asciiEncode(payload.uid));
  headers.set("x-audit-actor-role", asciiEncode(payload.role));
  headers.set(
    "x-audit-original-path",
    asciiEncode(req.nextUrl.pathname + req.nextUrl.search),
  );
  headers.set("x-audit-original-method", asciiEncode(req.method));
  headers.set("x-audit-reason", asciiEncode(reason.slice(0, 500)));

  return NextResponse.rewrite(url, { request: { headers } });
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const method = req.method;

  // ====== 静态资源 / _next / favicon 全部放行 ======
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/static") ||
    pathname === "/favicon.ico" ||
    pathname.endsWith(".png") ||
    pathname.endsWith(".jpg") ||
    pathname.endsWith(".svg") ||
    pathname.endsWith(".ico")
  ) {
    return NextResponse.next();
  }

  const token = extractToken(req);
  const payload = token ? await verifySessionToken(token) : null;
  const isLoggedIn = !!payload && payload.status === "active";

  // ====== API 路由处理 ======
  if (pathname.startsWith("/api/v1/")) {
    // 内部审计落库路由直接放行（其内部自行处理，避免递归）
    if (pathname === INTERNAL_AUDIT_PATH) {
      return NextResponse.next();
    }

    // 白名单直接放行
    for (const p of PUBLIC_APIS) {
      if (pathname === p || pathname.startsWith(p + "/")) {
        return NextResponse.next();
      }
    }

    // 文件接口既要服务登录态页面，也要服务对外 API Key 调用：
    // 带 Bearer 的请求由路由自行校验 key，需绕过会话校验（否则会话不存在会被一律 401）
    if (
      pathname.startsWith("/api/v1/files") &&
      (req.headers.get("authorization") || "").startsWith("Bearer ")
    ) {
      return NextResponse.next();
    }

    if (!isLoggedIn) {
      return NextResponse.json(
        { code: 401, msg: "未登录或会话已过期", data: null },
        { status: 401 }
      );
    }

    const isAdminPath = ADMIN_API_PATHS.some(
      (p) => pathname === p || pathname.startsWith(p + "/")
    );
    const isAdminWritePath = ADMIN_WRITE_API_PATHS.some(
      (p) => pathname === p || pathname.startsWith(p + "/")
    );
    const isLoginOnlyWritePath = LOGIN_ONLY_WRITE_PATHS.some(
      (p) => pathname === p || pathname.startsWith(p + "/")
    );
    if (isAdminPath && !roleAtLeast(payload!.role, "admin")) {
      return forbiddenWithAudit(req, payload!, "访问 admin-only 路径: " + pathname);
    }

    if (isAdminWritePath && WRITE_METHODS.has(method) && !roleAtLeast(payload!.role, "admin")) {
      return forbiddenWithAudit(
        req,
        payload!,
        "非 admin 执行受限写操作: " + method + " " + pathname,
      );
    }

    // 自助写接口（如改密）：仅需登录，不限制角色
    if (isLoginOnlyWritePath) {
      const requestHeaders = new Headers(req.headers);
      requestHeaders.set("x-user-id", payload!.uid);
      requestHeaders.set("x-user-role", payload!.role);
      return NextResponse.next({
        request: { headers: requestHeaders },
      });
    }

    const isQualityAdminWrite =
      payload!.role === "quality_admin" &&
      QUALITY_ADMIN_WRITE_PATHS.some((re) => re.test(pathname));

    if (
      !isAdminPath &&
      !isAdminWritePath &&
      WRITE_METHODS.has(method) &&
      !roleAtLeast(payload!.role, "member") &&
      !isQualityAdminWrite &&
      !ROLE_DELEGATED_WRITE_PATHS.some((re) => re.test(pathname))
    ) {
      return forbiddenWithAudit(
        req,
        payload!,
        "角色不足，执行写操作需要 member 及以上: " + method + " " + pathname,
      );
    }

    const requestHeaders = new Headers(req.headers);
    requestHeaders.set("x-user-id", payload!.uid);
    requestHeaders.set("x-user-role", payload!.role);

    return NextResponse.next({
      request: { headers: requestHeaders },
    });
  }

  // ====== 页面路由处理 ======
  const isPublicPage = PUBLIC_PAGES.includes(pathname);

  if (!isLoggedIn) {
    // 未登录 + 访问非公开页 → 跳登录
    if (!isPublicPage) {
      const loginUrl = new URL("/login", req.url);
      if (pathname !== "/") {
        loginUrl.searchParams.set("redirect", pathname);
      }
      return NextResponse.redirect(loginUrl);
    }
    return NextResponse.next();
  }

  // 已登录 + 首次登录强制改密 → 跳改密页
  if (payload!.must_change_password && pathname !== "/change-password") {
    return NextResponse.redirect(new URL("/change-password?first=1", req.url));
  }

  // 已登录 + 在改密页 + 非首次 → 允许
  if (pathname === "/change-password") {
    return NextResponse.next();
  }

  // 已登录 + 访问登录页 → 跳首页
  if (pathname === "/login") {
    return NextResponse.redirect(new URL("/", req.url));
  }

  // 管理员专属页面（清单见 @/lib/admin-pages）
  if (isAdminPage(pathname) && !roleAtLeast(payload!.role, "admin")) {
    return NextResponse.redirect(new URL("/", req.url));
  }

  const requestHeaders = new Headers(req.headers);
  requestHeaders.set("x-user-id", payload!.uid);
  requestHeaders.set("x-user-role", payload!.role);

  return NextResponse.next({
    request: { headers: requestHeaders },
  });
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
