import { NextRequest, NextResponse } from "next/server";

// ========== 页面白名单 ==========
const PUBLIC_PAGES = ["/login", "/change-password"];

// ========== API 白名单 ==========
const PUBLIC_APIS = [
  "/api/v1/auth/login",
  "/api/v1/auth/logout",
  "/api/v1/gateway/health",
];

// ========== 需要 admin 角色的 API 路径（写操作） ==========
// users 所有操作 admin-only；teams 写操作 admin-only，读操作登录即可
const ADMIN_API_PATHS = ["/api/v1/users"];
const ADMIN_WRITE_API_PATHS = ["/api/v1/teams"];

// ========== 写操作但仅需登录（不限制角色）的自助接口 ==========
const LOGIN_ONLY_WRITE_PATHS = ["/api/v1/auth/change-password"];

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
    // 白名单直接放行
    for (const p of PUBLIC_APIS) {
      if (pathname === p || pathname.startsWith(p + "/")) {
        return NextResponse.next();
      }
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
      return NextResponse.json(
        { code: 403, msg: "无权限执行此操作", data: null },
        { status: 403 }
      );
    }

    if (isAdminWritePath && WRITE_METHODS.has(method) && !roleAtLeast(payload!.role, "admin")) {
      return NextResponse.json(
        { code: 403, msg: "无权限执行此操作", data: null },
        { status: 403 }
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

    if (!isAdminPath && !isAdminWritePath && WRITE_METHODS.has(method) && !roleAtLeast(payload!.role, "member")) {
      return NextResponse.json(
        { code: 403, msg: "无权限执行此操作", data: null },
        { status: 403 }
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

  // 管理员权限页面检查
  if (pathname === "/users" && !roleAtLeast(payload!.role, "admin")) {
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
