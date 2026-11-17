/**
 * E2E：工作流 code 节点真实受限执行（python）。
 *
 * 覆盖：
 * 1) start → code(python) → end 真实运行成功，脚本读取 stdin 的 {context, inputs}，
 *    stdout 输出单个 JSON 对象；下游 end 节点拿到 code 节点输出；运行记录含 stdout/stderr/耗时。
 * 2) 超时脚本 → CODE_TIMEOUT（默认 10s 超时，强杀子进程）。
 * 3) 被静态检查拒绝的脚本 → CODE_REJECTED（直接写库构造历史数据，模拟保存校验上线前已存的工作流）。
 *
 * 前提：pnpm build:standalone；E2E webServer 由 playwright.config.ts 拉起（端口 3101）。
 */
import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { APP_DIR, requireDatabaseUrl } from './env';

const SUFFIX = String(Date.now()).slice(-6);
const WF_NAME = `E2E-代码节点-${SUFFIX}`;

const PY_OK = `
import json, sys
payload = json.load(sys.stdin)
context = payload.get("context") or {}
inputs = payload.get("inputs") or {}
q = int(context.get("query") or 0)
print(json.dumps({"echo": context.get("query"), "value": q + 1}))
`;

const PY_TIMEOUT = `
import time
time.sleep(30)
print("{}")
`;

const PY_REJECTED = `
import socket
print("{}")
`;

let wfId = '';
let lastRunId = '';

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

function graphWith(code: string) {
  return {
    nodes: [
      {
        id: 'start_1',
        type: 'start',
        position: { x: 80, y: 220 },
        data: {
          label: '开始',
          input_vars: [{ name: 'query', type: 'string', required: true, default_value: '20' }],
        },
      },
      {
        id: 'code_1',
        type: 'code',
        position: { x: 360, y: 220 },
        data: { label: '代码计算', code_language: 'python', code_content: code },
      },
      {
        id: 'end_1',
        type: 'end',
        position: { x: 640, y: 220 },
        data: { label: '结束', output_expr: '{{ code_1.value }}' },
      },
    ],
    edges: [
      { id: 'e1', source: 'start_1', target: 'code_1', sourceHandle: 'out', targetHandle: 'in' },
      { id: 'e2', source: 'code_1', target: 'end_1', sourceHandle: 'out', targetHandle: 'in' },
    ],
  };
}

/** 切到目标工作流画布 */
async function openWorkflow(page: import('@playwright/test').Page): Promise<void> {
  await page.goto('/workflow');
  await page.locator('button:has(div.text-sm.font-medium.leading-tight)').first().click();
  const item = page
    .locator('button')
    .filter({ has: page.locator('div.text-sm.font-medium.truncate') })
    .filter({ hasText: WF_NAME })
    .first();
  await expect(item).toBeVisible({ timeout: 15000 });
  await item.click();
  await expect(page.locator('.react-flow__node').filter({ hasText: '代码计算' }).first()).toBeVisible({
    timeout: 15000,
  });
}

/** 点击执行并等待新的一次运行进入终态，返回 runId */
async function runAndWait(page: import('@playwright/test').Page): Promise<string> {
  const prevRunId = lastRunId;
  await page.getByRole('button', { name: '执行', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('运行工作流');
  const dialog = page.getByRole('dialog');
  const queryBox = dialog.locator('textarea').first();
  await queryBox.fill('20');
  await page.getByRole('button', { name: '开始运行' }).click();

  let runId = '';
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/v1/workflows/${wfId}/runs`);
        const body = await res.json();
        const runs = (body.data ?? []) as Array<{ id: string; status: string }>;
        const latest = runs.find((r) => r.id !== prevRunId);
        if (!latest) return '';
        if (latest.status !== 'success' && latest.status !== 'failed' && latest.status !== 'waiting_human') {
          return '';
        }
        runId = latest.id;
        return latest.status;
      },
      { timeout: 45000 },
    )
    .not.toBe('');
  lastRunId = runId;
  return runId;
}

interface RunDetail {
  status: string;
  error_message: string | null;
  final_output: unknown;
  node_runs: Array<{
    node_id: string;
    status: string;
    output: Record<string, unknown> | null;
    error: string | null;
    duration_ms: number;
  }>;
}

test.describe.serial('工作流 code 节点受限执行', () => {
  test.beforeAll(async ({ request }) => {
    const wf = await apiData<{ id: string }>(request, 'post', '/api/v1/workflows', {
      name: WF_NAME,
      description: 'E2E 代码节点受限执行（测试后删除）',
      graph_json: graphWith(PY_OK),
    });
    wfId = wf.id;
  });

  test.afterAll(async ({ request }) => {
    const client = new pg.Client({ connectionString: requireDatabaseUrl() });
    await client.connect();
    try {
      await client.query(
        `DELETE FROM public.workflow_node_runs
         WHERE run_id IN (SELECT id FROM public.workflow_runs WHERE workflow_id = $1)`,
        [wfId],
      );
      await client.query(`DELETE FROM public.workflow_runs WHERE workflow_id = $1`, [wfId]);
      // 草稿/版本等附属数据（表不存在时忽略）
      for (const table of ['workflow_drafts', 'workflow_versions']) {
        await client.query(`DELETE FROM public.${table} WHERE workflow_id = $1`, [wfId]).catch(() => undefined);
      }
    } finally {
      await client.end();
    }
    await request.delete(`/api/v1/workflows/${wfId}`).catch(() => undefined);
  });

  test('python 正常执行：下游拿到结果，运行记录含 stdout/stderr/耗时', async ({ page }) => {
    await openWorkflow(page);
    const runId = await runAndWait(page);

    const detailRes = await page.request.get(`/api/v1/workflows/runs/${runId}`);
    const detail = (await detailRes.json()).data as RunDetail;
    expect(detail.status).toBe('success');
    expect(detail.final_output).toBe(21);

    const codeRun = detail.node_runs.find((n) => n.node_id === 'code_1');
    expect(codeRun?.status).toBe('success');
    expect(codeRun?.output?.value).toBe(21);
    expect(codeRun?.output?.echo).toBe('20');

    const meta = (codeRun?.output?.__code_exec__ ?? {}) as Record<string, unknown>;
    expect(meta.stdout).toContain('"value": 21');
    expect(meta.stderr).toBe('');
    expect(typeof meta.duration_ms).toBe('number');
    expect((meta.capabilities as Record<string, unknown>).processIsolation).toBe(true);
    expect((meta.capabilities as Record<string, unknown>).tempWorkdir).toBe(true);
    // 本机 Windows：如实标注无法强制断网/内存上限
    expect((meta.capabilities as Record<string, unknown>).networkIsolation).toBe(false);
    expect((meta.capabilities as Record<string, unknown>).memoryLimit).toBe(false);

    await expect(page.getByText('执行成功', { exact: true }).first()).toBeVisible({ timeout: 10000 });
    await shot(page, 'ui-code-node-python-run.png');
  });

  test('超时脚本：返回 CODE_TIMEOUT 并强制终止', async ({ page }) => {
    await apiData(page.request, 'put', `/api/v1/workflows/${wfId}`, { graph_json: graphWith(PY_TIMEOUT) });
    await openWorkflow(page);
    const runId = await runAndWait(page);

    const detailRes = await page.request.get(`/api/v1/workflows/runs/${runId}`);
    const detail = (await detailRes.json()).data as RunDetail;
    expect(detail.status).toBe('failed');
    expect(detail.error_message || '').toContain('CODE_TIMEOUT');

    const codeRun = detail.node_runs.find((n) => n.node_id === 'code_1');
    expect(codeRun?.status).toBe('failed');
    expect(codeRun?.error || '').toContain('[CODE_TIMEOUT]');
    const meta = (codeRun?.output?.__code_exec__ ?? {}) as Record<string, unknown>;
    expect(meta.code).toBe('CODE_TIMEOUT');

    await expect(page.getByText(/CODE_TIMEOUT/).first()).toBeVisible({ timeout: 10000 });
    await shot(page, 'ui-code-node-python-timeout.png');
  });

  test('被拒脚本：历史数据绕过保存校验，运行时返回 CODE_REJECTED', async ({ page }) => {
    // 直接写库，模拟保存校验上线前已存的危险脚本
    const client = new pg.Client({ connectionString: requireDatabaseUrl() });
    await client.connect();
    try {
      await client.query(`UPDATE public.workflows SET graph_json = $1::jsonb WHERE id = $2`, [
        JSON.stringify(graphWith(PY_REJECTED)),
        wfId,
      ]);
    } finally {
      await client.end();
    }

    await openWorkflow(page);
    const runId = await runAndWait(page);

    const detailRes = await page.request.get(`/api/v1/workflows/runs/${runId}`);
    const detail = (await detailRes.json()).data as RunDetail;
    expect(detail.status).toBe('failed');
    expect(detail.error_message || '').toContain('CODE_REJECTED');

    const codeRun = detail.node_runs.find((n) => n.node_id === 'code_1');
    expect(codeRun?.status).toBe('failed');
    expect(codeRun?.error || '').toContain('[CODE_REJECTED]');
    expect(codeRun?.error || '').toContain('import:socket');
    const meta = (codeRun?.output?.__code_exec__ ?? {}) as Record<string, unknown>;
    expect(meta.code).toBe('CODE_REJECTED');

    await expect(page.getByText(/CODE_REJECTED/).first()).toBeVisible({ timeout: 10000 });
    await shot(page, 'ui-code-node-python-rejected.png');
  });
});
