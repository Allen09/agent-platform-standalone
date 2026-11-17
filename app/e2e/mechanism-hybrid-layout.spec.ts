import { expect, request, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';

/**
 * hybrid 组合编排面板布局 E2E。
 *
 * 背景：面板顶部三栏（组合模式 / 子机理模型 / 子模型版本策略）曾因 Radix SelectTrigger
 * 默认 `w-fit` 撑破栅格列宽，在 1280 视口下横向重叠。
 *
 * 断言：
 * - 1280x800 / 1440x900 两视口下，三栏的标题与控件 boundingBox 互不重叠、均落在面板内；
 * - 面板自身无横向溢出（scrollWidth <= clientWidth + 1）；
 * - 只读态样式仍生效（琥珀横幅、只读徽标、combobox disabled）；
 * - 长文本被省略号截断而非撑破列宽（选中值 scrollWidth > clientWidth），title 保留完整值。
 *
 * 数据：临时创建 1 个长 code/name 的机理子模型 + 1 个 hybrid 模型（v1 发布 → 只读），
 * afterAll 软删除，可重复运行。
 */
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
const SUFFIX = String(Date.now());
// 编号规则：MM-<中间段>-<数字>，中间段刻意加长以复现真实编号长度
const CHILD_CODE = `MM-P3T215742E2ELAYOUT-${SUFFIX}`;
const LEGACY_CODE = `MM-E2ELAY-${SUFFIX}`;
const LLM_ALIAS = `e2e-layout-llm-${SUFFIX}`;

let api: APIRequestContext;
let childId = '';
let hybridId = '';
let aliasId = '';

interface VersionRow {
  id: string;
  version: number;
  status: string;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function req<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, data?: unknown): Promise<T> {
  const res = await api.fetch(path, { method, data });
  const text = await res.text();
  expect(res.status(), `${method} ${path} -> ${text}`).toBe(200);
  const body = JSON.parse(text) as { code: number; msg?: string; data: T };
  expect(body.code, `${method} ${path} -> ${body.msg}`).toBe(0);
  return body.data;
}

const hybridPanel = (page: Page): Locator => page.getByRole('tabpanel', { name: '组合编排' });
const modeSelect = (page: Page): Locator =>
  page.getByRole('combobox').filter({ hasText: /^(mechanism|llm)_first/ });
const childSelect = (page: Page): Locator => page.getByRole('combobox').filter({ hasText: CHILD_CODE });
const policySelect = (page: Page): Locator =>
  page.getByRole('combobox').filter({ hasText: /^(跟随最新已发布|固定版本)/ });

const COLUMNS = ['组合模式', '子机理模型', '子模型版本策略'] as const;

function requireBox(box: Box | null, name: string): Box {
  expect(box, `${name} 未渲染`).not.toBeNull();
  return box as Box;
}

function intersects(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

interface Measurement {
  panel: Box;
  metrics: { clientWidth: number; scrollWidth: number; scrollLeft: number };
  labels: Box[];
  controls: Box[];
}

async function openPanel(page: Page, viewport: { width: number; height: number }): Promise<Measurement> {
  await page.setViewportSize(viewport);
  await page.goto(`/mechanism-models/${hybridId}`);
  await page.getByRole('tab', { name: '组合编排' }).click();

  const panel = hybridPanel(page);
  await expect(panel.getByText('组合模式', { exact: true })).toBeVisible();

  const labelBoxes: Box[] = [];
  for (const name of COLUMNS) {
    labelBoxes.push(requireBox(await panel.getByText(name, { exact: true }).first().boundingBox(), `${name} 标题`));
  }
  const controlLocators = [modeSelect(page), childSelect(page), policySelect(page)];
  const controlBoxes: Box[] = [];
  for (let i = 0; i < controlLocators.length; i += 1) {
    controlBoxes.push(requireBox(await controlLocators[i].boundingBox(), `${COLUMNS[i]} 控件`));
  }

  const metrics = await panel.evaluate((el) => ({
    clientWidth: el.clientWidth,
    scrollWidth: el.scrollWidth,
    scrollLeft: el.scrollLeft,
  }));

  return {
    panel: requireBox(await panel.boundingBox(), '面板容器'),
    metrics,
    labels: labelBoxes,
    controls: controlBoxes,
  };
}

function assertLayout(m: Measurement, viewport: { width: number; height: number }): void {
  const tag = `${viewport.width}x${viewport.height}`;

  // 三栏标题 + 三栏控件：6 个盒子两两不重叠
  const named = [
    ...COLUMNS.map((name, i) => ({ name: `${name} 标题`, box: m.labels[i] })),
    ...COLUMNS.map((name, i) => ({ name: `${name} 控件`, box: m.controls[i] })),
  ];
  for (let i = 0; i < named.length; i += 1) {
    for (let j = i + 1; j < named.length; j += 1) {
      const a = named[i];
      const b = named[j];
      expect(
        intersects(a.box, b.box),
        `[${tag}] ${a.name} 与 ${b.name} 重叠：${JSON.stringify(a.box)} vs ${JSON.stringify(b.box)}`,
      ).toBe(false);
    }
  }

  // 全部落在面板容器内
  for (const item of named) {
    expect(item.box.x, `[${tag}] ${item.name} 左边界越界`).toBeGreaterThanOrEqual(m.panel.x - 0.5);
    expect(item.box.x + item.box.width, `[${tag}] ${item.name} 右边界越界`).toBeLessThanOrEqual(
      m.panel.x + m.panel.width + 0.5,
    );
    expect(item.box.y, `[${tag}] ${item.name} 上边界越界`).toBeGreaterThanOrEqual(m.panel.y - 0.5);
    expect(item.box.y + item.box.height, `[${tag}] ${item.name} 下边界越界`).toBeLessThanOrEqual(
      m.panel.y + m.panel.height + 0.5,
    );
  }

  // 标题与控件垂直对齐（同一行）
  for (let i = 1; i < m.labels.length; i += 1) {
    expect(Math.abs(m.labels[i].y - m.labels[0].y), `[${tag}] 标题行未对齐`).toBeLessThanOrEqual(2);
    expect(Math.abs(m.controls[i].y - m.controls[0].y), `[${tag}] 控件行未对齐`).toBeLessThanOrEqual(2);
  }

  // 面板无横向溢出
  expect(m.metrics.scrollWidth, `[${tag}] 面板横向溢出`).toBeLessThanOrEqual(m.metrics.clientWidth + 1);
  expect(m.metrics.scrollLeft, `[${tag}] 面板被横向滚动`).toBe(0);

  console.log(`[layout ${tag}] ` + JSON.stringify({ panel: m.panel, metrics: m.metrics, labels: m.labels, controls: m.controls }));
}

test.describe.configure({ timeout: 120_000 });

test.describe('hybrid 组合编排面板：三栏布局自适应且不重叠', () => {
  test.beforeAll(async () => {
    api = await request.newContext({ baseURL: BASE_URL, storageState: './e2e/.auth/state.json' });

    const alias = await req<{ id: string }>('POST', '/api/v1/model-aliases', {
      alias: LLM_ALIAS,
      description: 'e2e hybrid layout',
      models: [],
    });
    aliasId = alias.id;

    // 子模型：刻意用超长 code/name，复现真实环境里 Select 选中值过长的场景
    const child = await req<{ id: string }>('POST', '/api/v1/mechanism-models', {
      code: CHILD_CODE,
      name: `三期E2E-机理子模型-超长名称用于验证省略号截断-${SUFFIX}`,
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

    // hybrid 模型：v1 设置编排后直接发布 → 面板为只读态（同时验证只读样式）
    const hybrid = await req<{ id: string }>('POST', '/api/v1/mechanism-models', {
      code: LEGACY_CODE,
      name: `E2E 布局组合模型 ${SUFFIX}`,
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
          prompt_template: '机理预测 y={{mechanism.outputs.y}}。',
          on_failure: 'degrade',
        },
        output_var: 'llm_explanation',
      },
    });
    await req('POST', `/api/v1/mechanism-models/${hybridId}/versions/${hybridV1!.id}/publish`);
  });

  test.afterAll(async () => {
    for (const id of [hybridId, childId]) {
      if (!id) continue;
      await api.delete(`/api/v1/mechanism-models/${id}`).catch(() => {});
    }
    if (aliasId) await api.delete(`/api/v1/model-aliases/${aliasId}`).catch(() => {});
    await api.dispose();
  });

  test('1280x800：三栏互不重叠、无横向溢出，只读态样式生效', async ({ page }) => {
    const viewport = { width: 1280, height: 800 };
    const m = await openPanel(page, viewport);
    assertLayout(m, viewport);

    const panel = hybridPanel(page);
    await expect(panel.getByText('当前版本已发布，组合编排为只读', { exact: false })).toBeVisible();
    await expect(panel.getByText('只读', { exact: true })).toBeVisible();
    await expect(modeSelect(page)).toBeDisabled();
    await expect(childSelect(page)).toBeDisabled();
    await expect(policySelect(page)).toBeDisabled();
    await expect(panel.getByRole('button', { name: '保存组合编排' })).toBeDisabled();

    // 选中值被截断而非撑宽：完整值保留在 title 上
    const mode = modeSelect(page);
    await expect(mode).toHaveAttribute('title', 'mechanism_first');
    const valueOverflow = await mode.locator('[data-slot="select-value"]').evaluate((el) => ({
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
    }));
    expect(valueOverflow.scrollWidth, '组合模式选中值未截断（说明仍在撑宽列）').toBeGreaterThan(valueOverflow.clientWidth);

    await page.screenshot({ path: 'test-results/mechanism-hybrid-layout-1280.png', fullPage: true });
  });

  test('1440x900：三栏互不重叠、无横向溢出', async ({ page }) => {
    const viewport = { width: 1440, height: 900 };
    const m = await openPanel(page, viewport);
    assertLayout(m, viewport);
    await expect(modeSelect(page)).toBeDisabled();
    await expect(policySelect(page)).toBeDisabled();
    await page.screenshot({ path: 'test-results/mechanism-hybrid-layout-1440.png', fullPage: true });
  });
});
