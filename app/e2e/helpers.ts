import { expect, type Locator, type Page } from '@playwright/test';

/** 等待 sonner toast 出现（按文本过滤，避免表格文本误命中） */
export async function expectToast(page: Page, text: string | RegExp): Promise<void> {
  const toast = page.locator('[data-sonner-toast]').filter({ hasText: text }).first();
  await expect(toast).toBeVisible({ timeout: 10_000 });
}

/** 按 Label 文案定位其所在容器内的 input（Label 与 Input 是兄弟节点） */
export function fieldByLabel(scope: Locator, label: string): Locator {
  return scope.getByText(label, { exact: true }).locator('..').locator('input');
}

/** 按 Label 文案定位 textarea */
export function textareaByLabel(scope: Locator, label: string): Locator {
  return scope.getByText(label, { exact: true }).locator('..').locator('textarea');
}

/** Radix Select：点开触发器后选中指定选项 */
export async function selectOption(page: Page, trigger: Locator, optionText: string): Promise<void> {
  await trigger.click();
  await page.getByRole('option', { name: optionText, exact: true }).click();
}
