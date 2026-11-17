import { expect, request, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { expectToast, selectOption } from './helpers';

/**
 * hybrid 组合编排 E2E。
 *
 * 覆盖两件事：
 * 1. 已发布版本（readonly）：组合模式控件是真实 Radix Select，但 disabled，且有「只读」标识与醒目提示；
 *    「新建版本」创建草稿后立即可编辑。
 * 2. 草稿版本：UI 切换 mechanism_first / llm_first → 保存 → 刷新后保持 → 真实试算，
 *    调用记录里的 steps 顺序与 mode 一致。
 *
 * 数据：临时创建 1 个机理子模型 + 1 个 hybrid 模型，afterAll 软删除，可重复运行。
 */
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
const SUFFIX = String(Date.now());
const CHILD_CODE = `MM-E2EHYC-${SUFFIX}`;
const HYBRID_CODE = `MM-E2EHYH-${SUFFIX}`;
// 测试专用别名：models 为空，解析时立即返回 403，避免真实网关不可达导致的长时间等待
const LLM_ALIAS = `e2e-hybrid-llm-${SUFFIX}`;

let api: APIRequestContext;
let childId = '';
let hybridId = '';
let draftVersionId = '';
let aliasId = '';

interface VersionRow {
  id: string;
  version: number;
  status: string;
}

interface InvocationRow {
  steps?: Array<{ step_kind: 'mechanism' | 'llm'; step_index: number }>;
}

async function req<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, data?: unknown): Promise<T> {
  const res = await api.fetch(path, { method, data });
  const text = await res.text();
  expect(res.status(), `${method} ${path} -> ${text}`).toBe(200);
  const body = JSON.parse(text) as { code: number; msg?: string; data: T };
  expect(body.code, `${method} ${path} -> ${body.msg}`).toBe(0);
  return body.data;
}

// Radix Select 触发器的可访问名称受 aria-labelledby 影响，这里按可见文本过滤更稳妥
const modeSelect = (page: Page): Locator =>
  page.getByRole('combobox').filter({ hasText: /^(mechanism|llm)_first/ });
const versionSelect = (page: Page): Locator =>
  page.getByRole('combobox').filter({ hasText: /^v\d+ · / });
const hybridPanel = (page: Page): Locator => page.getByRole('tabpanel', { name: '组合编排' });

async function openHybridTab(page: Page, modelId: string, versionLabel?: string): Promise<void> {
  await page.goto(`/mechanism-models/${modelId}`);
  if (versionLabel) {
    await selectOption(page, versionSelect(page), versionLabel);
  }
  await page.getByRole('tab', { name: '组合编排' }).click();
}

async function readPlanMode(modelId: string, versionId: string): Promise<string> {
  const detail = await req<{ version: { hybrid_plan?: { mode?: string } } }>(
    'GET',
    `/api/v1/mechanism-models/${modelId}/versions/${versionId}`,
  );
  return String(detail.version.hybrid_plan?.mode ?? '');
}

async function trial(versionId: string): Promise<{ invocation_id: string; outputs: Record<string, unknown> }> {
  return req<{ invocation_id: string; outputs: Record<string, unknown> }>(
    'POST',
    `/api/v1/mechanism-models/${hybridId}/versions/${versionId}/test`,
    { inputs: { x: 1000 } },
  );
}

async function stepKinds(invocationId: string): Promise<string[]> {
  const row = await req<InvocationRow>('GET', `/api/v1/mechanism-models/${hybridId}/invocations/${invocationId}`);
  return (row.steps ?? []).sort((a, b) => a.step_index - b.step_index).map((s) => s.step_kind);
}

test.describe.configure({ timeout: 150_000 });

test.describe('hybrid 组合编排：只读态与组合模式切换', () => {
  test.beforeAll(async () => {
    api = await request.newContext({ baseURL: BASE_URL, storageState: './e2e/.auth/state.json' });

    // 0) 测试专用 LLM 别名（models 为空，解析即失败，不触发真实网关调用）
    const alias = await req<{ id: string }>('POST', '/api/v1/model-aliases', {
      alias: LLM_ALIAS,
      description: 'e2e hybrid mode',
      models: [],
    });
    aliasId = alias.id;

    // 1) 机理子模型：x(kg) -> y(kg)，发布后供 hybrid 调用
    const child = await req<{ id: string }>('POST', '/api/v1/mechanism-models', {
      code: CHILD_CODE,
      name: `E2E 组合子模型 ${SUFFIX}`,
      kind: 'mechanism',
      process_code: 'IRON_BF',
    });
    childId = child.id;
    const childVersions = await req<VersionRow[]>('GET', `/api/v1/mechanism-models/${childId}/versions`);
    const childV1 = childVersions.find((v) => v.version === 1);
    expect(childV1, '子模型缺少 v1').toBeTruthy();
    await req('PUT', `/api/v1/mechanism-models/${childId}/versions/${childV1!.id}`, {
      variables: [
        { direction: 'input', code: 'x', name: '输入 x', unit: 'kg', data_type: 'number', required: true, sort_order: 0 },
        { direction: 'output', code: 'y', name: '输出 y', unit: 'kg', data_type: 'number', sort_order: 1 },
      ],
      formulas: [{ output_code: 'y', expression: 'x', unit: 'kg' }],
    });
    await req('POST', `/api/v1/mechanism-models/${childId}/versions/${childV1!.id}/publish`);

    // 2) hybrid 模型：v1 发布（只读）+ 基于 v1 创建 v2 草稿（可编辑）
    const hybrid = await req<{ id: string }>('POST', '/api/v1/mechanism-models', {
      code: HYBRID_CODE,
      name: `E2E 组合模型 ${SUFFIX}`,
      kind: 'hybrid',
      process_code: 'IRON_BF',
    });
    hybridId = hybrid.id;
    const hybridVersions = await req<VersionRow[]>('GET', `/api/v1/mechanism-models/${hybridId}/versions`);
    const hybridV1 = hybridVersions.find((v) => v.version === 1);
    expect(hybridV1, 'hybrid 模型缺少 v1').toBeTruthy();
    await req('PUT', `/api/v1/mechanism-models/${hybridId}/versions/${hybridV1!.id}`, {
      variables: [
        { direction: 'output', code: 'llm_explanation', name: 'LLM 解释', unit: null, data_type: 'string', sort_order: 0 },
      ],
      formulas: [],
    });
    await req('PUT', `/api/v1/mechanism-models/${hybridId}/versions/${hybridV1!.id}/hybrid`, {
      plan: {
        mode: 'mechanism_first',
        mechanism: {
          model_id: childId,
          version_policy: 'latest_published',
          input_mapping: { x: '{{inputs.x}}' },
          params: {},
          strict_unit: false,
          on_failure: 'degrade',
          fallback_outputs: {},
        },
        llm: {
          model_alias: LLM_ALIAS,
          system_prompt: '你是炼钢工艺专家。',
          prompt_template: '机理预测 y={{mechanism.outputs.y}}，输入 x={{inputs.x}}。请用两句话解释。',
          on_failure: 'degrade',
        },
        output_var: 'llm_explanation',
      },
    });
    await req('POST', `/api/v1/mechanism-models/${hybridId}/versions/${hybridV1!.id}/publish`);
    const draft = await req<{ version: VersionRow }>('POST', `/api/v1/mechanism-models/${hybridId}/versions`, {
      base_version: 1,
      change_summary: 'e2e 组合模式切换',
    });
    draftVersionId = draft.version.id;
  });

  test.afterAll(async () => {
    for (const id of [hybridId, childId]) {
      if (!id) continue;
      await api.delete(`/api/v1/mechanism-models/${id}`).catch(() => {});
    }
    if (aliasId) await api.delete(`/api/v1/model-aliases/${aliasId}`).catch(() => {});
    await api.dispose();
  });

  test('已发布版本：组合模式为真实控件但 disabled，只读提示清晰；新建版本后恢复可编辑', async ({ page }) => {
    await openHybridTab(page, hybridId);
    const panel = hybridPanel(page);

    // 发布时间：v1 只读提示 + 只读标识
    await expect(panel.getByText('当前版本已发布，组合编排为只读', { exact: false })).toBeVisible();
    await expect(panel.getByText('只读', { exact: true })).toBeVisible();

    // 控件本身是 Radix Select（combobox），而不是静态文本；但处于 disabled
    const mode = modeSelect(page);
    await expect(mode).toHaveAttribute('role', 'combobox');
    await expect(mode).toHaveAttribute('data-disabled', '');
    await expect(mode).toBeDisabled();
    await expect(mode).toContainText('mechanism_first');
    await expect(panel.getByRole('button', { name: '保存组合编排' })).toBeDisabled();

    // JSON 输入框同样只读，不存在“半可编辑”（input_mapping / params / system_prompt / prompt_template）
    const textareas = panel.locator('textarea');
    await expect(textareas).toHaveCount(4);
    for (let i = 0; i < 4; i += 1) {
      await expect(textareas.nth(i)).toBeDisabled();
    }

    // 「新建版本」路径可用：创建草稿后组合模式立即解除禁用
    await page.getByRole('button', { name: '新建版本' }).click();
    await expectToast(page, /已创建草稿 v\d+/);
    await expect(page.getByRole('combobox').filter({ hasText: /^v\d+ · 草稿/ })).toBeVisible();
    await expect(panel.getByText('当前版本已发布，组合编排为只读', { exact: false })).toHaveCount(0);
    await expect(mode).toBeEnabled();
  });

  test('草稿版本：切换为 llm_first 保存后刷新保持，试算 steps 为 LLM → 机理', async ({ page }) => {
    await openHybridTab(page, hybridId, 'v2 · 草稿');
    const panel = hybridPanel(page);
    const mode = modeSelect(page);
    await expect(mode).toBeEnabled();
    await expect(mode).toContainText('mechanism_first');

    await selectOption(page, mode, 'llm_first（LLM 出假设 → 机理试算）');
    await expect(mode).toContainText('llm_first');
    await expect(panel.getByText('hypothesis.schema（JSON 数组）')).toBeVisible();
    await panel.getByRole('button', { name: '保存组合编排' }).click();
    await expectToast(page, '组合编排已保存');
    await expect(mode).toContainText('llm_first');

    // 刷新后（重新选中草稿版本）仍是新值
    await openHybridTab(page, hybridId, 'v2 · 草稿');
    await expect(modeSelect(page)).toContainText('llm_first');
    await expect(modeSelect(page)).toBeEnabled();
    await expect(hybridPanel(page).getByText('当前版本已发布，组合编排为只读', { exact: false })).toHaveCount(0);

    // 持久化 + 真实试算：mode=llm_first，steps 顺序 llm -> mechanism
    expect(await readPlanMode(hybridId, draftVersionId)).toBe('llm_first');
    const result = await trial(draftVersionId);
    expect(result.invocation_id).toBeTruthy();
    expect(result.outputs['y']).toBe(1000);
    expect(await stepKinds(result.invocation_id)).toEqual(['llm', 'mechanism']);
  });

  test('草稿版本：切回 mechanism_first 保存后试算 steps 为 机理 → LLM', async ({ page }) => {
    await openHybridTab(page, hybridId, 'v2 · 草稿');
    const panel = hybridPanel(page);
    const mode = modeSelect(page);
    await expect(mode).toContainText('llm_first');

    await selectOption(page, mode, 'mechanism_first（机理先算 → LLM 解释）');
    await expect(mode).toContainText('mechanism_first');
    await expect(panel.getByText('hypothesis.schema（JSON 数组）')).toHaveCount(0);
    await panel.getByRole('button', { name: '保存组合编排' }).click();
    await expectToast(page, '组合编排已保存');

    expect(await readPlanMode(hybridId, draftVersionId)).toBe('mechanism_first');
    const result = await trial(draftVersionId);
    expect(result.invocation_id).toBeTruthy();
    expect(result.outputs['y']).toBe(1000);
    expect(await stepKinds(result.invocation_id)).toEqual(['mechanism', 'llm']);
  });
});
