import { expect, test, type Locator } from '@playwright/test';
import { expectToast, fieldByLabel, selectOption } from './helpers';

/**
 * 数据源管理页（/mechanism-data-sources）浏览器 E2E。
 * 覆盖：列表、新建（http provider）、测试连接、启停、编辑、缺必填、明文密钥被拒。
 */
const DS_NAME = `E2E-DATASOURCE-${Date.now()}`;

function providerSelect(dialog: Locator): Locator {
  return dialog.getByText('provider', { exact: true }).locator('..').getByRole('combobox');
}

test.describe('数据源管理', () => {
  test('列表页渲染：标题、表头与登记入口', async ({ page }) => {
    const res = await page.goto('/mechanism-data-sources');
    expect(res?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: '数据源管理' })).toBeVisible();
    await expect(page.getByRole('columnheader', { name: 'provider' })).toBeVisible();
    await expect(page.getByRole('button', { name: '登记数据源' })).toBeVisible();
  });

  test('新建缺必填：前端校验拦截', async ({ page }) => {
    await page.goto('/mechanism-data-sources');
    await page.getByRole('button', { name: '登记数据源' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '数据源名称必填');
    await expect(dialog).toBeVisible();
    await expect(page.getByRole('cell', { name: DS_NAME })).toHaveCount(0);
  });

  test('http provider 必填校验与明文密钥被拒', async ({ page }) => {
    await page.goto('/mechanism-data-sources');
    await page.getByRole('button', { name: '登记数据源' }).click();
    const dialog = page.getByRole('dialog');
    await fieldByLabel(dialog, '名称 *').fill(`${DS_NAME}-BAD`);
    await selectOption(page, providerSelect(dialog), 'http');
    await fieldByLabel(dialog, 'auth_ref（env:NAME）').fill('sk-live-plaintext-12345');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '明文密钥');
    await expect(page.getByRole('cell', { name: `${DS_NAME}-BAD` })).toHaveCount(0);
  });

  test('新建 http 数据源：字段随 provider 展开并保存成功', async ({ page }) => {
    await page.goto('/mechanism-data-sources');
    await page.getByRole('button', { name: '登记数据源' }).click();
    const dialog = page.getByRole('dialog');
    await fieldByLabel(dialog, '名称 *').fill(DS_NAME);
    await selectOption(page, providerSelect(dialog), 'http');
    await fieldByLabel(dialog, 'base_url').fill('http://127.0.0.1:18081');
    await fieldByLabel(dialog, '路径模板').fill('/values');
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '已登记');

    const row = page.getByRole('row').filter({ hasText: DS_NAME });
    await expect(row).toHaveCount(1);
    await expect(row.getByText('http', { exact: true })).toBeVisible();
    await expect(row.getByText('http://127.0.0.1:18081/values')).toBeVisible();
  });

  test('测试连接：真实请求 mock 数据源返回成功', async ({ page }) => {
    await page.goto('/mechanism-data-sources');
    const row = page.getByRole('row').filter({ hasText: DS_NAME });
    await row.getByRole('button', { name: '测试' }).click();
    await expectToast(page, '连接成功');
  });

  test('启停：切换开关并回写状态', async ({ page }) => {
    await page.goto('/mechanism-data-sources');
    const row = page.getByRole('row').filter({ hasText: DS_NAME });
    await row.getByRole('switch').click();
    await expectToast(page, '已停用');
    await expect(row.getByText('停用')).toBeVisible();

    await row.getByRole('switch').click();
    await expectToast(page, '已启用');
    await expect(row.getByText('启用')).toBeVisible();
  });

  test('编辑：改名后重新加载仍生效', async ({ page }) => {
    await page.goto('/mechanism-data-sources');
    const row = page.getByRole('row').filter({ hasText: DS_NAME });
    await row.getByRole('button', { name: '编辑', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('编辑数据源')).toBeVisible();
    await fieldByLabel(dialog, '名称 *').fill(`${DS_NAME}-EDITED`);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expectToast(page, '已更新');

    await page.reload();
    await expect(page.getByRole('row').filter({ hasText: `${DS_NAME}-EDITED` })).toHaveCount(1);
    await expect(page.getByRole('cell', { name: DS_NAME, exact: true })).toHaveCount(0);
  });
});
