import { expect, test } from '@playwright/test';
import { expectToast, fieldByLabel } from './helpers';

/**
 * 运行服务登记页（/mechanism-runtimes）浏览器 E2E。
 * 覆盖：列表、新建、测试连接（真实 HTTP 到 mock 服务）、启停、编辑、缺必填、明文密钥被拒。
 * 数据源：globalSetup 建的 admin 账号 + 页面上真实新建的记录；teardown 按 E2E- 前缀清理。
 */
const RUNTIME_NAME = `E2E-RUNTIME-${Date.now()}`;

test.describe('运行服务登记', () => {
  test('列表页渲染：标题、表头与登记入口', async ({ page }) => {
    const res = await page.goto('/mechanism-runtimes');
    expect(res?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: '运行服务登记' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '名称' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: '地址' })).toBeVisible();
    await expect(page.getByRole('button', { name: '登记服务' })).toBeVisible();
  });

  test('新建缺必填：保存被前端校验拦截，不产生记录', async ({ page }) => {
    await page.goto('/mechanism-runtimes');
    await page.getByRole('button', { name: '登记服务' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('登记运行服务')).toBeVisible();
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '名称与 base_url 为必填项');
    // 对话框保持打开，且列表未新增
    await expect(dialog).toBeVisible();
    await expect(page.getByRole('cell', { name: RUNTIME_NAME })).toHaveCount(0);
  });

  test('明文密钥被拒：auth_ref 非 env:NAME 引用时保存失败', async ({ page }) => {
    await page.goto('/mechanism-runtimes');
    await page.getByRole('button', { name: '登记服务' }).click();
    const dialog = page.getByRole('dialog');
    await fieldByLabel(dialog, '名称 *').fill(`${RUNTIME_NAME}-BAD`);
    await fieldByLabel(dialog, 'base_url *').fill('http://127.0.0.1:18081');
    await fieldByLabel(dialog, 'auth_ref（env:NAME）').fill('sk-live-plaintext-12345');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '明文密钥');
    await expect(page.getByRole('cell', { name: `${RUNTIME_NAME}-BAD` })).toHaveCount(0);
  });

  test('新建成功：列表出现且默认启用', async ({ page }) => {
    await page.goto('/mechanism-runtimes');
    await page.getByRole('button', { name: '登记服务' }).click();
    const dialog = page.getByRole('dialog');
    await fieldByLabel(dialog, '名称 *').fill(RUNTIME_NAME);
    await fieldByLabel(dialog, 'base_url *').fill('http://127.0.0.1:18081');
    await fieldByLabel(dialog, '路径模板').fill('/predict');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '已登记');

    const row = page.getByRole('row').filter({ hasText: RUNTIME_NAME });
    await expect(row).toHaveCount(1);
    await expect(row.getByText('启用')).toBeVisible();
    await expect(row.getByText('http://127.0.0.1:18081/predict')).toBeVisible();
  });

  test('测试连接：真实请求 mock 服务返回成功', async ({ page }) => {
    await page.goto('/mechanism-runtimes');
    const row = page.getByRole('row').filter({ hasText: RUNTIME_NAME });
    await row.getByRole('button', { name: '测试' }).click();
    await expectToast(page, /连接成功（\d+ms）/);
  });

  test('启停：切换开关并回写状态', async ({ page }) => {
    await page.goto('/mechanism-runtimes');
    const row = page.getByRole('row').filter({ hasText: RUNTIME_NAME });
    await row.getByRole('switch').click();
    await expectToast(page, '已停用');
    await expect(row.getByText('停用')).toBeVisible();

    await row.getByRole('switch').click();
    await expectToast(page, '已启用');
    await expect(row.getByText('启用')).toBeVisible();
  });

  test('编辑：改名后列表与持久化一致', async ({ page }) => {
    await page.goto('/mechanism-runtimes');
    const row = page.getByRole('row').filter({ hasText: RUNTIME_NAME });
    await row.getByRole('button', { name: '编辑', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('编辑运行服务')).toBeVisible();
    await fieldByLabel(dialog, '名称 *').fill(`${RUNTIME_NAME}-EDITED`);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '已更新');

    await page.reload();
    const edited = page.getByRole('row').filter({ hasText: `${RUNTIME_NAME}-EDITED` });
    await expect(edited).toHaveCount(1);
    await expect(page.getByRole('cell', { name: RUNTIME_NAME, exact: true })).toHaveCount(0);
  });
});
