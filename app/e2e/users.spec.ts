import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { expectToast, fieldByLabel } from './helpers';

/**
 * 用户管理入口 E2E。
 *
 * 入口约定：`/users` 是唯一的用户管理入口（侧边栏「权限管理 → 用户管理」）；
 * 「系统设置 → 用户与权限」只保留 RBAC 只读说明 + admin 可见的跳转链接，不含用户表格与任何 Crud 入口。
 *
 * 数据：globalSetup 写入的 admin storageState；用例内创建的账号在 afterAll 里通过
 * 真实 DELETE /api/v1/users/:id 清理，保证可重复运行。
 */
const SUFFIX = Date.now();
const CREATED_EMAIL = `e2e-user-${SUFFIX}@platform.local`;
const CREATED_NAME = `E2E用户-${SUFFIX}`;
const MEMBER_EMAIL = `e2e-member-${SUFFIX}@platform.local`;
const MEMBER_NAME = `E2E成员-${SUFFIX}`;
const MEMBER_PASSWORD = 'E2eMember!2026';

const createdIds: string[] = [];

async function createUserViaApi(
  api: APIRequestContext,
  data: Record<string, unknown>,
): Promise<string> {
  const res = await api.post('/api/v1/users', { data });
  expect(res.status(), `创建用户 HTTP 状态：${await res.text()}`).toBe(200);
  const body = await res.json();
  expect(body.code).toBe(0);
  createdIds.push(body.data.id);
  return body.data.id;
}

test.describe('用户管理入口与 RBAC 只读说明', () => {
  test.afterAll(async ({ request: api }) => {
    for (const id of createdIds) {
      await api.delete(`/api/v1/users/${id}`).catch(() => {});
    }
  });

  test('admin：系统设置只展示只读说明，并可跳转 /users', async ({ page }) => {
    await page.goto('/system');
    await page.getByRole('tab', { name: '用户与权限' }).click();

    // 角色说明限定在 Tab 面板内，避免与侧边栏/用户菜单里的同名文案冲突
    const panel = page.getByRole('tabpanel', { name: '用户与权限' });
    await expect(panel.getByRole('heading', { name: '角色与权限' })).toBeVisible();
    await expect(panel.getByText('管理员', { exact: true })).toBeVisible();
    await expect(panel.getByText('成员', { exact: true })).toBeVisible();
    await expect(panel.getByText('查看者', { exact: true })).toBeVisible();

    // 只读：系统设置内不应出现用户表格、表头与任何创建入口
    await expect(panel.getByRole('table')).toHaveCount(0);
    await expect(panel.getByRole('columnheader')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '新建用户' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '添加用户' })).toHaveCount(0);

    // admin 可见跳转入口，点击后进入唯一的用户管理页
    const link = panel.getByRole('link', { name: '前往用户管理' });
    await expect(link).toBeVisible();
    await link.click();
    await expect(page).toHaveURL(/\/users$/);
    // 布局顶层有同名 h1，这里断言组件内的 h3
    await expect(page.getByRole('heading', { level: 3, name: '用户管理' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '邮箱' })).toBeVisible();
    await expect(page.getByRole('button', { name: '新建用户' })).toBeVisible();
  });

  test('admin 在 /users 真实点击「新建用户」创建并刷新列表', async ({ page }) => {
    await page.goto('/users');
    await expect(page.getByRole('heading', { level: 3, name: '用户管理' })).toBeVisible();

    await page.getByRole('button', { name: '新建用户' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('新建用户')).toBeVisible();

    await fieldByLabel(dialog, '邮箱 *').fill(CREATED_EMAIL);
    await fieldByLabel(dialog, '姓名 *').fill(CREATED_NAME);
    const responsePromise = page.waitForResponse(
      (r) => r.url().includes('/api/v1/users') && r.request().method() === 'POST',
    );
    await dialog.getByRole('button', { name: '创建', exact: true }).click();
    const createRes = await responsePromise;
    expect(createRes.status()).toBe(200);
    const createBody = await createRes.json();
    expect(createBody.code).toBe(0);
    createdIds.push(createBody.data.id);

    await expectToast(page, /用户创建成功/);
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // 列表自动刷新：新用户出现在表格中（默认角色查看者）
    const row = page.getByRole('row').filter({ hasText: CREATED_EMAIL });
    await expect(row).toHaveCount(1);
    await expect(row.getByText(CREATED_NAME)).toBeVisible();
    await expect(row.getByText('查看者')).toBeVisible();
  });

  test('member：系统设置只看到只读说明，无跳转与任何操作入口', async ({ page }) => {
    await page.goto('/system');
    const origin = new URL(page.url()).origin;

    const api = await request.newContext({ baseURL: origin });
    try {
      await createUserViaApi(api, {
        email: MEMBER_EMAIL,
        display_name: MEMBER_NAME,
        role: 'member',
        password: MEMBER_PASSWORD,
        must_change_password: false,
      });

      const loginRes = await api.post('/api/v1/auth/login', {
        data: { email: MEMBER_EMAIL, password: MEMBER_PASSWORD },
      });
      expect(loginRes.status()).toBe(200);
      const state = await api.storageState();
      await page.context().addCookies(state.cookies);

      await page.goto('/system');
      await page.getByRole('tab', { name: '用户与权限' }).click();

      const panel = page.getByRole('tabpanel', { name: '用户与权限' });
      await expect(panel.getByRole('heading', { name: '角色与权限' })).toBeVisible();
      await expect(panel.getByText('成员', { exact: true })).toBeVisible();
      // 非 admin：无跳转入口、无表格、无创建入口
      await expect(page.getByRole('link', { name: '前往用户管理' })).toHaveCount(0);
      await expect(page.getByRole('table')).toHaveCount(0);
      await expect(page.getByRole('button', { name: '新建用户' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: '添加用户' })).toHaveCount(0);
    } finally {
      await api.dispose();
    }
  });
});
