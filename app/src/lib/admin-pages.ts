// 管理员专属页面清单（单一数据源）
// - middleware.ts 用 isAdminPage() 做页面访问鉴权
// - app-sidebar.tsx 用 ADMIN_PAGES 过滤仅管理员可见的菜单项
// 新增管理员页面只需在此数组追加路径，middleware 与侧边栏同步生效。

export const ADMIN_PAGES = ["/users", "/org-units", "/audit", "/monitor", "/kernel/policies", "/kernel/scenario-factory"] as const;

export type AdminPage = (typeof ADMIN_PAGES)[number];

/** 判断给定路径是否为管理员专属页面 */
export function isAdminPage(pathname: string): boolean {
  return (ADMIN_PAGES as readonly string[]).includes(pathname);
}
