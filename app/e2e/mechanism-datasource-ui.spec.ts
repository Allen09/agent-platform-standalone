/**
 * E2E：数据源作为输入的界面配置（试算面板 / 工作流节点 / 调用记录）。
 *
 * 前提：pnpm build:standalone；mock 服务由 playwright.config.ts 拉起（端口 18081）。
 * 数据源：http GET /datasource/bof → {"data":{"T_in":1650,"ratio":0.06}}
 * 样例模型公式：endpoint_temp = temperature * (1 - ratio)
 * - 数据源铺底、无手工值 → 1650 * (1 - 0.06) = 1551
 * - 手工覆盖 temperature=1700 → 1700 * 0.94 = 1598
 * - 不选数据源、手工 1600/0.05 → 1520（回归）
 *
 * 数据源 source_values（数据源自带值）：
 * - manual/workflow provider 才能填，http 隐藏并提示“此处不生效”
 * - manual + source_values {"temperature":1600,"heat_loss_coef":0.05} → 1520；手工 1700 → 1615
 * - workflow provider 在节点执行时按 field_mapping 从节点上下文路径取值（start_1.temperature）
 */
import { test, expect, request as playwrightRequest } from '@playwright/test';
import crypto from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { APP_DIR, requireDatabaseUrl } from './env';

const SUFFIX = String(Date.now()).slice(-6);
const DS_NAME = `E2E-DS-源-${SUFFIX}`;
const DS_OFF_NAME = `E2E-DS-停用-${SUFFIX}`;
const DS_MANUAL_NAME = `E2E-DS-手工-${SUFFIX}`;
const DS_WF_NAME = `E2E-DS-流程-${SUFFIX}`;
const MODEL_CODE = `MM-DSE2E-${SUFFIX}`;
const MODEL_NAME = `E2E 数据源模型 ${SUFFIX}`;
const WF_NAME = `E2E-数据源工作流-${SUFFIX}`;
const WF_SRC_NAME = `E2E-源值工作流-${SUFFIX}`;
const VIEWER_EMAIL = `e2e-viewer-ds-${SUFFIX}@platform.local`;
const VIEWER_PASSWORD = 'E2e!Viewer-2026';
const MOCK_BASE = 'http://127.0.0.1:18081';
// 现有 BOF 模型：temperature(输入) / heat_loss_coef(参数)，y = temperature*(1 - heat_loss_coef)
const BOF_ID = 'mm_mw03dfqs001ad3';

let dsId = '';
let dsOffId = '';
let dsManualId = '';
let dsWfId = '';
let modelId = '';
let versionId = '';
let bofVersionId = '';
let wfId = '';
let wfSrcId = '';
let viewerId = '';

async function shot(page: import('@playwright/test').Page, name: string): Promise<string> {
  const dir = resolve(APP_DIR, 'test-results');
  mkdirSync(dir, { recursive: true });
  const file = resolve(dir, name);
  await page.screenshot({ path: file });
  return file;
}

async function apiData<T = Record<string, unknown>>(
  req: import('@playwright/test').APIRequestContext,
  method: 'get' | 'post' | 'put' | 'delete',
  path: string,
  data?: unknown,
): Promise<T> {
  const res = await req[method](path, data === undefined ? undefined : { data });
  const body = await res.json();
  if (!res.ok() || body.code !== 0) {
    throw new Error(`${method.toUpperCase()} ${path} 失败：HTTP ${res.status()} ${body.msg ?? ''}`);
  }
  return body.data as T;
}

test.describe.serial('数据源输入（界面配置）', () => {
  test.beforeAll(async ({ request }) => {
    // 1) 数据源（启用 + 停用）
    const ds = await apiData<{ id: string }>(request, 'post', '/api/v1/mechanism-data-sources', {
      name: DS_NAME,
      provider: 'http',
      description: 'E2E 数据源：BOF 输入铺底',
      base_url: MOCK_BASE,
      method: 'GET',
      path_template: '/datasource/bof',
      field_mapping: {
        temperature: 'data.T_in',
        heat_loss_coef: 'data.ratio',
        ratio: 'data.ratio',
      },
      timeout_ms: 5000,
      max_retries: 0,
      enabled: true,
    });
    dsId = ds.id;

    const dsOff = await apiData<{ id: string }>(request, 'post', '/api/v1/mechanism-data-sources', {
      name: DS_OFF_NAME,
      provider: 'http',
      base_url: MOCK_BASE,
      method: 'GET',
      path_template: '/datasource/bof',
      field_mapping: { temperature: 'data.T_in' },
      timeout_ms: 5000,
      enabled: false,
    });
    dsOffId = dsOff.id;

    // 1.1) manual / workflow 数据源（自带值输入框应出现）
    const dsManual = await apiData<{ id: string }>(request, 'post', '/api/v1/mechanism-data-sources', {
      name: DS_MANUAL_NAME,
      provider: 'manual',
      description: 'E2E 手工数据源：只认 source_values',
      enabled: true,
    });
    dsManualId = dsManual.id;

    const dsWf = await apiData<{ id: string }>(request, 'post', '/api/v1/mechanism-data-sources', {
      name: DS_WF_NAME,
      provider: 'workflow',
      description: 'E2E 工作流数据源：按 field_mapping 从节点上下文取值',
      // 变量编码 → 节点上下文路径（start 节点输入以扁平 key + start_1 命名空间同时可见）
      field_mapping: {
        temperature: 'start_1.temperature',
        ratio: 'start_1.ratio',
      },
      enabled: true,
    });
    dsWfId = dsWf.id;

    // 2) 临时机理模型（published），公式与 BOF 相同，供工作流节点使用
    const model = await apiData<{ id: string }>(request, 'post', '/api/v1/mechanism-models', {
      code: MODEL_CODE,
      name: MODEL_NAME,
      description: 'E2E 临时模型（数据源端到端，测试后删除）',
      process_code: 'STEEL_BOF',
      mechanism_type: 'physical',
      kind: 'mechanism',
    });
    modelId = model.id;

    const detail = await apiData<{ versions: Array<{ id: string }> }>(
      request,
      'get',
      `/api/v1/mechanism-models/${modelId}`,
    );
    versionId = detail.versions[0].id;

    const bofDetail = await apiData<{ versions: Array<{ id: string; version: number }> }>(
      request,
      'get',
      `/api/v1/mechanism-models/${BOF_ID}`,
    );
    bofVersionId = bofDetail.versions.find((v) => v.version === 1)?.id ?? bofDetail.versions[0].id;

    await apiData(request, 'put', `/api/v1/mechanism-models/${modelId}/versions/${versionId}`, {
      variables: [
        { direction: 'input', code: 'temperature', name: '终点温度', unit: '℃', data_type: 'number', required: true, sort_order: 1 },
        { direction: 'input', code: 'ratio', name: '热损系数', data_type: 'number', required: true, sort_order: 2 },
        { direction: 'output', code: 'endpoint_temp', name: '终点预测温度', unit: '℃', data_type: 'number', required: true, sort_order: 3 },
      ],
      formulas: [
        { output_code: 'endpoint_temp', expression: 'temperature * (1 - ratio)', sort_order: 1 },
      ],
      change_summary: 'e2e 数据源工作流节点',
    });
    await apiData(request, 'post', `/api/v1/mechanism-models/${modelId}/versions/${versionId}/validate`, {});
    await apiData(request, 'post', `/api/v1/mechanism-models/${modelId}/versions/${versionId}/publish`, {});

    // 3) 工作流：Start → 机理模型节点 → End（数据源在界面上选择）
    const graph = {
      nodes: [
        { id: 'start_1', type: 'start', position: { x: 80, y: 220 }, data: { label: '开始', input_vars: [] } },
        {
          id: 'm1',
          type: 'mechanism_model',
          position: { x: 380, y: 220 },
          data: {
            label: 'E2E 机理节点',
            mechanism_model_id: modelId,
            version_policy: 'latest_published',
            mechanism_input_mapping: {},
            mechanism_params: {},
            mechanism_data_source_id: '',
          },
        },
        { id: 'end_1', type: 'end', position: { x: 700, y: 220 }, data: { label: '结束', output_expr: '$.endpoint_temp' } },
      ],
      edges: [
        { id: 'e1', source: 'start_1', target: 'm1', sourceHandle: 'out', targetHandle: 'in' },
        { id: 'e2', source: 'm1', target: 'end_1', sourceHandle: 'out', targetHandle: 'in' },
      ],
    };
    const wf = await apiData<{ id: string }>(request, 'post', '/api/v1/workflows', {
      name: WF_NAME,
      description: 'E2E 数据源工作流（测试后删除）',
      graph_json: graph,
    });
    wfId = wf.id;

    // 3.1) 第二张工作流：Start 声明 temperature/ratio 输入，供 workflow 数据源按上下文路径取值
    const graphSrc = {
      nodes: [
        {
          id: 'start_1',
          type: 'start',
          position: { x: 80, y: 220 },
          data: {
            label: '开始',
            input_vars: [
              { name: 'temperature', type: 'number', required: true },
              { name: 'ratio', type: 'number', required: true },
            ],
          },
        },
        {
          id: 'm1',
          type: 'mechanism_model',
          position: { x: 380, y: 220 },
          data: {
            label: '源值机理节点',
            mechanism_model_id: modelId,
            version_policy: 'latest_published',
            mechanism_input_mapping: {},
            mechanism_params: {},
            mechanism_data_source_id: '',
          },
        },
        { id: 'end_1', type: 'end', position: { x: 700, y: 220 }, data: { label: '结束', output_expr: '$.endpoint_temp' } },
      ],
      edges: [
        { id: 'e1', source: 'start_1', target: 'm1', sourceHandle: 'out', targetHandle: 'in' },
        { id: 'e2', source: 'm1', target: 'end_1', sourceHandle: 'out', targetHandle: 'in' },
      ],
    };
    const wfSrc = await apiData<{ id: string }>(request, 'post', '/api/v1/workflows', {
      name: WF_SRC_NAME,
      description: 'E2E 源值工作流（测试后删除）',
      graph_json: graphSrc,
    });
    wfSrcId = wfSrc.id;

    // 4) 临时 viewer 账号（校验 403 语义）
    viewerId = `u-e2e-viewer-ds-${SUFFIX}`;
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto
      .scryptSync(VIEWER_PASSWORD, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 })
      .toString('hex');
    const client = new pg.Client({ connectionString: requireDatabaseUrl() });
    await client.connect();
    try {
      await client.query(
        `INSERT INTO public.users (id, email, display_name, status, role, password_hash, password_salt, must_change_password)
         VALUES ($1,$2,$3,'active','viewer',$4,$5,false)
         ON CONFLICT (email) DO UPDATE SET role = 'viewer', status = 'active', password_hash = EXCLUDED.password_hash, password_salt = EXCLUDED.password_salt, must_change_password = false`,
        [viewerId, VIEWER_EMAIL, 'E2E 数据源 Viewer', hash, salt],
      );
    } finally {
      await client.end();
    }
  });

  test.afterAll(async ({ request }) => {
    // 调用记录 / 工作流运行记录（直接写库清理）
    const client = new pg.Client({ connectionString: requireDatabaseUrl() });
    await client.connect();
    try {
      await client.query(
        `DELETE FROM public.mechanism_model_invocations
         WHERE model_id = $1 OR data_source_id = ANY($2) OR workflow_id = ANY($3)`,
        [modelId, [dsId, dsOffId, dsManualId, dsWfId], [wfId, wfSrcId]],
      );
      await client.query(
        `DELETE FROM public.workflow_node_runs WHERE run_id IN (SELECT id FROM public.workflow_runs WHERE workflow_id = ANY($1))`,
        [[wfId, wfSrcId]],
      );
      await client.query(`DELETE FROM public.workflow_runs WHERE workflow_id = ANY($1)`, [[wfId, wfSrcId]]);
      if (viewerId) {
        await client.query(`DELETE FROM public.users WHERE id = $1 AND email LIKE 'e2e-viewer-ds-%'`, [viewerId]);
      }
    } finally {
      await client.end();
    }
    await request.delete(`/api/v1/workflows/${wfId}`).catch(() => undefined);
    await request.delete(`/api/v1/workflows/${wfSrcId}`).catch(() => undefined);
    await request.delete(`/api/v1/mechanism-models/${modelId}`).catch(() => undefined);
    await request.delete(`/api/v1/mechanism-data-sources/${dsId}`).catch(() => undefined);
    await request.delete(`/api/v1/mechanism-data-sources/${dsOffId}`).catch(() => undefined);
    await request.delete(`/api/v1/mechanism-data-sources/${dsManualId}`).catch(() => undefined);
    await request.delete(`/api/v1/mechanism-data-sources/${dsWfId}`).catch(() => undefined);
  });

  test('试算面板：数据源铺底 → 1551，手工覆盖 → 1598，回归 1520', async ({ page }) => {
    await page.goto(`/mechanism-models/${BOF_ID}`);
    // 切到 v1（公式 temperature*(1-heat_loss_coef)）
    await page.locator('button[role="combobox"]').filter({ hasText: /v\d+ ·/ }).click();
    await page.getByRole('option', { name: /^v1 ·/ }).click();
    await expect(page.getByPlaceholder('输入数值').first()).toBeVisible();

    // 选数据源（默认“不使用数据源”）
    const dsTrigger = () =>
      page.locator('button[role="combobox"]').filter({ hasText: /不使用数据源|E2E-DS-源-/ }).first();
    await dsTrigger().click();
    await page.getByRole('option', { name: new RegExp(DS_NAME) }).click();
    await expect(page.getByText('数据源会先铺底，手工填写优先覆盖；未填写的变量由数据源提供')).toBeVisible();

    // 不填手工值 → 数据源铺底
    await page.getByRole('button', { name: '运行试算' }).click();
    await expect(page.locator('pre.text-emerald-300').first()).toContainText('1551', { timeout: 15000 });
    await expect(page.getByTestId('test-result-data-source')).toContainText(DS_NAME);
    await shot(page, 'ui-datasource-test-panel.png');

    // 手工覆盖 temperature=1700 → 1700 * 0.94 = 1598
    await page.getByPlaceholder('输入数值').nth(0).fill('1700');
    await page.getByRole('button', { name: '运行试算' }).click();
    await expect(page.locator('pre.text-emerald-300').first()).toContainText('1598', { timeout: 15000 });
    await shot(page, 'ui-datasource-test-override.png');

    // 回归：不选数据源，1600 / 0.05 → 1520
    await dsTrigger().click();
    await page.getByRole('option', { name: '不使用数据源' }).click();
    await page.getByPlaceholder('输入数值').nth(0).fill('1600');
    await page.getByPlaceholder('输入数值').nth(1).fill('0.05');
    await page.getByRole('button', { name: '运行试算' }).click();
    await expect(page.locator('pre.text-emerald-300').first()).toContainText('1520', { timeout: 15000 });
    await expect(page.getByTestId('test-result-data-source')).toContainText('—');
  });

  test('调用记录：列表与详情展示数据源名称 + id', async ({ page }) => {
    await page.goto(`/mechanism-models/${BOF_ID}`);
    // 列表：最后一次“不使用数据源”的记录显示「—」，之前带数据源的记录显示名称与 id
    await page.getByRole('tab', { name: '调用记录' }).click();
    await expect(page.getByRole('columnheader', { name: '数据源' })).toBeVisible();
    await expect(page.getByText(dsId, { exact: true }).first()).toBeVisible();

    // 打开带数据源的最新记录详情：按数据源单元格所在行定位「详情」
    const row = page.getByRole('row').filter({ hasText: DS_NAME }).first();
    await row.getByRole('button', { name: '详情' }).click();
    await expect(page.getByRole('dialog')).toContainText('调用详情');
    await expect(page.getByRole('dialog')).toContainText(`数据源：${DS_NAME}（${dsId}）`);
    await shot(page, 'ui-datasource-invocation-detail.png');
  });

  test('工作流节点：界面选数据源 → 保存 → 运行输出 1551 且 __mechanism.data_source_id 有值', async ({ page }) => {
    await page.goto('/workflow');
    // 打开工作流下拉（标题按钮）并选中临时工作流
    await page.locator('button:has(div.text-sm.font-medium.leading-tight)').first().click();
    const wfMenuItem = page
      .locator('button')
      .filter({ has: page.locator('div.text-sm.font-medium.truncate') })
      .filter({ hasText: WF_NAME })
      .first();
    await expect(wfMenuItem).toBeVisible();
    await wfMenuItem.click();
    const node = page.locator('.react-flow__node').filter({ hasText: 'E2E 机理节点' }).first();
    await expect(node).toBeVisible({ timeout: 15000 });
    await node.click();

    // 配置面板：数据源（可选）→ 选择 E2E 数据源
    await page.locator('button[role="combobox"]').filter({ hasText: '不使用数据源' }).first().click();
    await page.getByRole('option', { name: new RegExp(DS_NAME) }).click();
    await expect(page.getByText('数据源查询参数（JSON，可选）', { exact: true })).toBeVisible();

    // 保存（结构校验：数据源必须存在且启用）
    const saveResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/workflows/${wfId}`) && r.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: '保存', exact: true }).click();
    expect((await saveResp).status()).toBe(200);

    // 执行 → 开始运行
    await page.getByRole('button', { name: '执行', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('运行工作流');
    await page.getByRole('button', { name: '开始运行' }).click();

    // 等待运行完成，取服务端运行详情断言输出与 __mechanism
    let runId = '';
    await expect
      .poll(async () => {
        const res = await page.request.get(`/api/v1/workflows/${wfId}/runs`);
        const body = await res.json();
        const runs = (body.data ?? []) as Array<{ id: string; status: string }>;
        const done = runs.find((r) => r.status === 'completed' || r.status === 'success' || r.status === 'failed');
        if (done) runId = done.id;
        return done?.status ?? '';
      }, { timeout: 30000 })
      .not.toBe('');

    const detailRes = await page.request.get(`/api/v1/workflows/runs/${runId}`);
    const detail = (await detailRes.json()).data as {
      status: string;
      node_runs: Array<{ node_id: string; status: string; output: Record<string, unknown> | null; error: string | null }>;
    };
    expect(detail.status).not.toBe('failed');
    const mech = detail.node_runs.find((n) => n.node_id === 'm1');
    expect(mech?.status).toBe('success');
    const output = (mech?.output ?? {}) as Record<string, unknown>;
    expect(output.endpoint_temp).toBe(1551);
    const meta = output.__mechanism as Record<string, unknown>;
    expect(meta.data_source_id).toBe(dsId);
    expect(meta.data_source_name).toBe(DS_NAME);

    // 截图：左侧节点选中态 + 右侧数据源配置
    await shot(page, 'ui-datasource-workflow-node.png');
  });

  test('保存校验：数据源不存在 / 已停用 → 400 明确文案', async ({ page }) => {
    const baseGraph = {
      nodes: [
        { id: 'start_1', type: 'start', position: { x: 80, y: 220 }, data: { label: '开始', input_vars: [] } },
        {
          id: 'm1',
          type: 'mechanism_model',
          position: { x: 380, y: 220 },
          data: {
            label: 'E2E 机理节点',
            mechanism_model_id: modelId,
            version_policy: 'latest_published',
            mechanism_input_mapping: {},
            mechanism_params: {},
          },
        },
        { id: 'end_1', type: 'end', position: { x: 700, y: 220 }, data: { label: '结束', output_expr: '$.endpoint_temp' } },
      ],
      edges: [
        { id: 'e1', source: 'start_1', target: 'm1', sourceHandle: 'out', targetHandle: 'in' },
        { id: 'e2', source: 'm1', target: 'end_1', sourceHandle: 'out', targetHandle: 'in' },
      ],
    };
    const put = async (ds: string) => {
      const g = JSON.parse(JSON.stringify(baseGraph));
      g.nodes[1].data.mechanism_data_source_id = ds;
      const res = await page.request.put(`/api/v1/workflows/${wfId}`, {
        data: { name: WF_NAME, description: '', graph_json: g },
      });
      return { status: res.status(), body: await res.json() };
    };

    const missing = await put('ds_not_exists_e2e');
    expect(missing.status).toBe(400);
    expect(String(missing.body.msg)).toContain('引用的数据源不存在：ds_not_exists_e2e');

    const disabled = await put(dsOffId);
    expect(disabled.status).toBe(400);
    expect(String(disabled.body.msg)).toContain('引用的数据源已停用');

    // 复原为启用中的数据源，保持工作流可再次保存
    const ok = await put(dsId);
    expect(ok.status).toBe(200);
  });

  test('权限：viewer 携带数据源发起试算仍是 403', async () => {
    const baseURL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
    const ctx = await playwrightRequest.newContext({ baseURL });
    const login = await ctx.post('/api/v1/auth/login', {
      data: { email: VIEWER_EMAIL, password: VIEWER_PASSWORD },
    });
    expect(login.ok()).toBe(true);
    const res = await ctx.post(`/api/v1/mechanism-models/${BOF_ID}/versions/${bofVersionId}/test`, {
      data: { data_source_id: dsId, inputs: {} },
    });
    expect(res.status()).toBe(403);
    await ctx.dispose();
  });

  // ==================== source_values（数据源自带值） ====================

  test('试算面板：manual 数据源自带值 1520，手工覆盖 1615（0.06 时 1598），非对象明确报错', async ({ page }) => {
    await page.goto(`/mechanism-models/${BOF_ID}`);
    await page.locator('button[role="combobox"]').filter({ hasText: /v\d+ ·/ }).click();
    await page.getByRole('option', { name: /^v1 ·/ }).click();
    await expect(page.getByPlaceholder('输入数值').first()).toBeVisible();

    // 选 manual 数据源 → 自带值输入框出现
    const dsTrigger = () =>
      page.locator('button[role="combobox"]').filter({ hasText: /不使用数据源|E2E-DS-手工-/ }).first();
    await dsTrigger().click();
    await page.getByRole('option', { name: new RegExp(DS_MANUAL_NAME) }).click();

    const valuesBox = page.getByTestId('test-source-values');
    await expect(valuesBox).toBeVisible();
    await expect(valuesBox).toHaveAttribute('placeholder', '{"temperature": 1600, "heat_loss_coef": 0.05}');

    // 非对象：明确报错，不发起试算
    await valuesBox.fill('[]');
    await page.getByRole('button', { name: '运行试算' }).click();
    await expect(page.getByText('数据源自带值必须是 JSON 对象（变量编码 → 值）')).toBeVisible();

    // 1600 * (1 - 0.05) = 1520
    await valuesBox.fill('{"temperature":1600,"heat_loss_coef":0.05}');
    await page.getByRole('button', { name: '运行试算' }).click();
    await expect(page.locator('pre.text-emerald-300').first()).toContainText('1520', { timeout: 15000 });
    await expect(page.getByTestId('test-result-data-source')).toContainText(DS_MANUAL_NAME);
    await shot(page, 'ui-source-values-test-panel.png');

    // 手工覆盖 temperature=1700 → 1700 * 0.95 = 1615（需求写的 1598 需 heat_loss_coef=0.06）
    await page.getByPlaceholder('输入数值').nth(0).fill('1700');
    await page.getByRole('button', { name: '运行试算' }).click();
    await expect(page.locator('pre.text-emerald-300').first()).toContainText('1615', { timeout: 15000 });

    // 自带值改成 0.06 → 1700 * 0.94 = 1598，验证需求里的数值在 0.06 下成立
    await valuesBox.fill('{"temperature":1600,"heat_loss_coef":0.06}');
    await page.getByRole('button', { name: '运行试算' }).click();
    await expect(page.locator('pre.text-emerald-300').first()).toContainText('1598', { timeout: 15000 });
  });

  test('试算面板：http 数据源时自带值输入框隐藏并说明“此处不生效”', async ({ page }) => {
    await page.goto(`/mechanism-models/${BOF_ID}`);
    await page.locator('button[role="combobox"]').filter({ hasText: /v\d+ ·/ }).click();
    await page.getByRole('option', { name: /^v1 ·/ }).click();
    await expect(page.getByPlaceholder('输入数值').first()).toBeVisible();

    await page
      .locator('button[role="combobox"]')
      .filter({ hasText: /不使用数据源|E2E-DS-源-/ })
      .first()
      .click();
    await page.getByRole('option', { name: new RegExp(DS_NAME) }).click();

    await expect(page.getByTestId('test-source-values')).toHaveCount(0);
    await expect(page.getByTestId('test-source-values-disabled-hint')).toHaveText('该数据源由远端拉取，此处不生效');
    await shot(page, 'ui-source-values-http-hidden.png');
  });

  test('工作流节点：workflow 数据源按 field_mapping 读节点上下文 → 1520，__mechanism 带数据源', async ({ page }) => {
    await page.goto('/workflow');
    await page.locator('button:has(div.text-sm.font-medium.leading-tight)').first().click();
    const wfMenuItem = page
      .locator('button')
      .filter({ has: page.locator('div.text-sm.font-medium.truncate') })
      .filter({ hasText: WF_SRC_NAME })
      .first();
    await expect(wfMenuItem).toBeVisible();
    await wfMenuItem.click();

    const node = page.locator('.react-flow__node').filter({ hasText: '源值机理节点' }).first();
    await expect(node).toBeVisible({ timeout: 15000 });
    await node.click();

    // http 数据源 → 自带值输入框隐藏（同样的 provider 控制）
    await page.locator('button[role="combobox"]').filter({ hasText: '不使用数据源' }).first().click();
    await page.getByRole('option', { name: new RegExp(DS_NAME) }).click();
    await expect(page.getByTestId('mechanism-source-values')).toHaveCount(0);
    await expect(page.getByTestId('mechanism-source-values-disabled-hint')).toHaveText('该数据源由远端拉取，此处不生效');

    // workflow 数据源 → 自带值输入框出现
    await page.locator('button[role="combobox"]').filter({ hasText: DS_NAME }).first().click();
    await page.getByRole('option', { name: new RegExp(DS_WF_NAME) }).click();
    const valuesBox = page.getByTestId('mechanism-source-values');
    await expect(valuesBox).toBeVisible();
    await expect(valuesBox).toHaveAttribute('placeholder', '{"temperature": 1600, "heat_loss_coef": 0.05}');
    await valuesBox.fill('{"ratio":0.05}');

    // 保存：请求体里必须带上 mechanism_source_values
    const saveResp = page.waitForResponse(
      (r) => r.url().includes(`/api/v1/workflows/${wfSrcId}`) && r.request().method() === 'PUT',
    );
    await page.getByRole('button', { name: '保存', exact: true }).click();
    const saved = await saveResp;
    expect(saved.status()).toBe(200);
    const body = JSON.parse(saved.request().postData() || '{}') as {
      graph_json?: { nodes?: Array<{ id: string; data: Record<string, unknown> }> };
    };
    const m1Data = body.graph_json?.nodes?.find((n) => n.id === 'm1')?.data ?? {};
    expect(m1Data.mechanism_source_values).toEqual({ ratio: 0.05 });
    await shot(page, 'ui-source-values-workflow-node.png');

    // 执行：start 输入 1600 / 0.05 → 数据源按上下文路径取值 → 1600 * (1 - 0.05) = 1520
    await page.getByRole('button', { name: '执行', exact: true }).click();
    await expect(page.getByRole('dialog')).toContainText('运行工作流');
    const numInputs = page.getByRole('dialog').locator('input[type="number"]');
    await numInputs.nth(0).fill('1600');
    await numInputs.nth(1).fill('0.05');
    await page.getByRole('button', { name: '开始运行' }).click();

    let runId = '';
    await expect
      .poll(
        async () => {
          const res = await page.request.get(`/api/v1/workflows/${wfSrcId}/runs`);
          const runs = ((await res.json()).data ?? []) as Array<{ id: string; status: string }>;
          const done = runs.find(
            (r) => r.status === 'completed' || r.status === 'success' || r.status === 'failed',
          );
          if (done) runId = done.id;
          return done?.status ?? '';
        },
        { timeout: 30000 },
      )
      .not.toBe('');

    const detailRes = await page.request.get(`/api/v1/workflows/runs/${runId}`);
    const detail = (await detailRes.json()).data as {
      status: string;
      node_runs: Array<{ node_id: string; status: string; output: Record<string, unknown> | null }>;
    };
    expect(detail.status).not.toBe('failed');
    const mech = detail.node_runs.find((n) => n.node_id === 'm1');
    expect(mech?.status).toBe('success');
    const output = (mech?.output ?? {}) as Record<string, unknown>;
    expect(output.endpoint_temp).toBe(1520);
    const meta = output.__mechanism as Record<string, unknown>;
    expect(meta.data_source_id).toBe(dsWfId);
    expect(meta.data_source_name).toBe(DS_WF_NAME);
  });

  test('HTTP invoke 回归：workflow provider 无节点上下文时只认 source_values（不报错）', async ({ request }) => {
    const res = await request.post(`/api/v1/mechanism-models/${modelId}/invoke`, {
      data: { data_source_id: dsWfId, source_values: { temperature: 1600, ratio: 0.05 } },
    });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.code).toBe(0);
    expect(body.data.outputs.endpoint_temp).toBe(1520);
    // 调用记录里能追溯数据源
    const inv = await request.get(`/api/v1/mechanism-models/${modelId}/invocations/${body.data.invocation_id}`);
    const invBody = await inv.json();
    expect(invBody.data.data_source_id).toBe(dsWfId);
  });
});
