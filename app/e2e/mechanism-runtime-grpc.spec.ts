import { expect, request, test, type APIRequestContext } from '@playwright/test';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { resolve } from 'node:path';
import { decodeStruct, encodeStructFields } from '../src/lib/runtime/grpc';

/**
 * gRPC runtime 端到端（A 方案最小闭环）。
 *
 * 在测试进程内起一个真实 gRPC mock server（同一份 runtime.proto / health.proto），
 * 通过平台 API 登记 runtime → 测试连接 → 绑定模型版本 → invoke → 校验 invocation 落库；
 * 并覆盖 UNAVAILABLE → NETWORK_ERROR 与「运行服务」页认证方式选项一致性。
 *
 * 前置：`pnpm build:standalone`（webServer 起 standalone 产物，同时验证 proto/grpc 依赖已打进产物）。
 */
const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
const PROTO_DIR = resolve(process.cwd(), 'src/lib/runtime/proto');
const LOADER_OPTIONS = { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true };
const SUFFIX = String(Date.now());
const MODEL_CODE = `MM-E2EGRPC-${SUFFIX}`;

type AnyObj = Record<string, unknown>;
type UnaryHandler = (
  call: grpc.ServerUnaryCall<AnyObj, AnyObj>,
  callback: grpc.sendUnaryData<AnyObj>,
) => void;

interface GrpcMock {
  target: string;
  port: number;
  close: () => Promise<void>;
}

function loadService(file: string, path: string): grpc.ServiceDefinition {
  const pkg = grpc.loadPackageDefinition(
    protoLoader.loadSync(resolve(PROTO_DIR, file), LOADER_OPTIONS),
  ) as unknown as AnyObj;
  let cursor: AnyObj = pkg;
  for (const part of path.split('.')) cursor = cursor[part] as AnyObj;
  return (cursor as AnyObj).service as grpc.ServiceDefinition;
}

async function startGrpcMock(): Promise<GrpcMock> {
  const server = new grpc.Server();
  const runtimeImpl: Record<string, UnaryHandler> = {
    Invoke: (call, callback) => {
      const inputs = decodeStruct(call.request.inputs);
      callback(null, {
        outputs: { fields: encodeStructFields({ y: Number(inputs.x ?? 0) * 2, flag: true }) },
        unit_warnings: ['unit auto'],
      });
    },
  };
  const healthImpl: Record<string, UnaryHandler> = {
    Check: (_call, callback) => callback(null, { status: 'SERVING' }),
  };
  server.addService(
    loadService('runtime.proto', 'runtime.v1.Runtime'),
    runtimeImpl as unknown as grpc.UntypedServiceImplementation,
  );
  server.addService(
    loadService('health.proto', 'grpc.health.v1.Health'),
    healthImpl as unknown as grpc.UntypedServiceImplementation,
  );

  const port = await new Promise<number>((resolvePort, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) reject(err);
      else resolvePort(boundPort);
    });
  });
  return {
    target: `127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((done) => {
        server.forceShutdown();
        done();
      }),
  };
}

let api: APIRequestContext;
let mock: GrpcMock;
let deadPort = 0;
let runtimeId = '';
let deadRuntimeId = '';
let legacyRuntimeId = '';
let modelId = '';

interface TestResult {
  ok: boolean;
  runtime_type: string;
  outputs: Record<string, number>;
  http_status: number | null;
  latency_ms: number;
  attempts: number;
  error_code: string | null;
  error: string | null;
  raw_response: string | null;
}

interface InvocationRow {
  runtime_type: string | null;
  http_status: number | null;
  attempts: number | null;
  error_code: string | null;
  outputs: Record<string, unknown>;
  raw_response: string | null;
}

async function req<T>(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, data?: unknown): Promise<T> {
  const res = await api.fetch(path, { method, data });
  const text = await res.text();
  expect(res.status(), `${method} ${path} -> ${text}`).toBe(200);
  const body = JSON.parse(text) as { code: number; msg?: string; data: T };
  expect(body.code, `${method} ${path} -> ${body.msg}`).toBe(0);
  return body.data;
}

test.describe.configure({ timeout: 150_000 });

test.describe('gRPC runtime 端到端与认证方式一致性', () => {
  test.beforeAll(async () => {
    api = await request.newContext({ baseURL: BASE_URL, storageState: './e2e/.auth/state.json' });
    mock = await startGrpcMock();

    // UNAVAILABLE 场景：先占一个端口再关掉，确保指向「已关闭」的地址
    const temp = await startGrpcMock();
    deadPort = temp.port;
    await temp.close();

    // 1) 登记 gRPC runtime（统一 Invoke 契约）
    runtimeId = (
      await req<{ id: string }>('POST', '/api/v1/mechanism-runtimes', {
        name: `E2E-GRPC-${SUFFIX}`,
        type: 'grpc',
        base_url: `grpc://${mock.target}`,
        default_timeout_ms: 5000,
        max_retries: 0,
      })
    ).id;

    deadRuntimeId = (
      await req<{ id: string }>('POST', '/api/v1/mechanism-runtimes', {
        name: `E2E-GRPC-DEAD-${SUFFIX}`,
        type: 'grpc',
        base_url: `grpc://127.0.0.1:${deadPort}`,
        default_timeout_ms: 2000,
        max_retries: 0,
      })
    ).id;

    // 2) 模型 v1：x -> y，绑定 runtime 后发布
    const model = await req<{ id: string }>('POST', '/api/v1/mechanism-models', {
      code: MODEL_CODE,
      name: `E2E gRPC 模型 ${SUFFIX}`,
      kind: 'mechanism',
      process_code: 'IRON_BF',
    });
    modelId = model.id;
    const versions = await req<Array<{ id: string; version: number }>>(
      'GET',
      `/api/v1/mechanism-models/${modelId}/versions`,
    );
    const v1 = versions.find((v) => v.version === 1);
    expect(v1, '模型缺少 v1').toBeTruthy();
    await req('PUT', `/api/v1/mechanism-models/${modelId}/versions/${v1!.id}`, {
      variables: [
        { direction: 'input', code: 'x', name: '输入 x', unit: 'kg', data_type: 'number', required: true, sort_order: 0 },
        { direction: 'output', code: 'y', name: '输出 y', unit: 'kg', data_type: 'number', sort_order: 1 },
      ],
      formulas: [{ output_code: 'y', expression: 'x', unit: 'kg' }],
    });
    await req('PUT', `/api/v1/mechanism-models/${modelId}/versions/${v1!.id}/runtime`, {
      execution_mode: 'runtime',
      runtime_id: runtimeId,
      runtime_config: {},
    });
    await req('POST', `/api/v1/mechanism-models/${modelId}/versions/${v1!.id}/publish`);
  });

  test.afterAll(async () => {
    if (modelId) await api.delete(`/api/v1/mechanism-models/${modelId}`).catch(() => {});
    for (const id of [runtimeId, deadRuntimeId, legacyRuntimeId]) {
      if (id) await api.delete(`/api/v1/mechanism-runtimes/${id}`).catch(() => {});
    }
    if (mock) await mock.close();
    await api.dispose();
  });

  test('测试连接：真实 gRPC 调用成功，输出只保留数值', async () => {
    const result = await req<TestResult>('POST', `/api/v1/mechanism-runtimes/${runtimeId}/test`, {
      inputs: { x: 10 },
      output_codes: ['y'],
    });
    expect(result.ok).toBe(true);
    expect(result.runtime_type).toBe('grpc');
    expect(result.outputs.y).toBe(20);
    expect(result.http_status).toBe(grpc.status.OK);
    expect(result.attempts).toBeGreaterThanOrEqual(1);
    expect(result.latency_ms).toBeGreaterThanOrEqual(0);
    expect(result.error_code).toBeNull();
    expect(result.raw_response ?? '').toContain('"y":20');
  });

  test('健康检查：grpc.health.v1 Check 返回 SERVING → healthy', async () => {
    const health = await req<{ ok: boolean; status: string; latency_ms: number | null; http_status: number | null }>(
      'POST',
      `/api/v1/mechanism-runtimes/${runtimeId}/health`,
    );
    expect(health.ok).toBe(true);
    expect(health.status).toBe('healthy');
    expect(health.latency_ms ?? -1).toBeGreaterThanOrEqual(0);
  });

  test('invoke：runtime_type=grpc 正确落库（状态/输出/原始响应）', async () => {
    const invoked = await req<{
      outputs: Record<string, number>;
      invocation_id: string;
      execution_mode: string;
    }>('POST', `/api/v1/mechanism-models/${modelId}/invoke`, {
      inputs: { x: 15 },
      params: {},
    });
    expect(invoked.execution_mode).toBe('runtime');
    expect(invoked.outputs.y).toBe(30);

    const row = await req<InvocationRow>(
      'GET',
      `/api/v1/mechanism-models/${modelId}/invocations/${invoked.invocation_id}`,
    );
    expect(row.runtime_type).toBe('grpc');
    expect(row.http_status).toBe(grpc.status.OK);
    expect(row.attempts).toBe(1);
    expect(row.error_code).toBeNull();
    expect(Number(row.outputs.y)).toBe(30);
    expect(row.raw_response ?? '').toContain('"y":30');
  });

  test('UNAVAILABLE：测试连接返回 NETWORK_ERROR 且可重试语义保留', async () => {
    const result = await req<TestResult>('POST', `/api/v1/mechanism-runtimes/${deadRuntimeId}/test`, {
      inputs: { x: 1 },
    });
    expect(result.ok).toBe(false);
    expect(result.error_code).toBe('NETWORK_ERROR');
    expect(result.http_status).toBe(grpc.status.UNAVAILABLE);
    expect(result.error ?? '').toContain('UNAVAILABLE');
  });

  test('登记页：类型支持 gRPC，认证方式只提供解析器支持的项（无 header）', async ({ page }) => {
    await page.goto('/mechanism-runtimes');
    await page.getByRole('button', { name: '登记服务' }).click();
    const dialog = page.getByRole('dialog');

    const typeSelect = dialog.getByText('类型', { exact: true }).locator('..').getByRole('combobox');
    await typeSelect.click();
    await expect(page.getByRole('option', { name: /gRPC（统一 Invoke）/ })).toBeVisible();
    await page.keyboard.press('Escape');

    const authSelect = dialog.getByText('认证方式', { exact: true }).locator('..').getByRole('combobox');
    await authSelect.click();
    await expect(page.getByRole('option', { name: '无', exact: true })).toBeVisible();
    await expect(page.getByRole('option', { name: /Bearer/ })).toBeVisible();
    await expect(page.getByRole('option', { name: /Basic/ })).toBeVisible();
    await expect(page.getByRole('option', { name: /API Key/ })).toBeVisible();
    const mtls = page.getByRole('option', { name: /mTLS（暂不支持）/ });
    await expect(mtls).toBeVisible();
    await expect(mtls).toHaveAttribute('aria-disabled', 'true');
    await expect(page.getByRole('option', { name: /header/i })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await dialog.getByRole('button', { name: '取消' }).click();
  });

  test('老数据 auth_type=header：编辑页有可读提示且不静默失效', async ({ page }) => {
    legacyRuntimeId = (
      await req<{ id: string }>('POST', '/api/v1/mechanism-runtimes', {
        name: `E2E-GRPC-LEGACY-${SUFFIX}`,
        type: 'grpc',
        base_url: `grpc://${mock.target}`,
      })
    ).id;
    // 模拟历史数据（旧版页面曾写入 header）：直接回写 auth_type
    await req('PUT', `/api/v1/mechanism-runtimes/${legacyRuntimeId}`, { auth_type: 'header' });

    await page.goto('/mechanism-runtimes');
    const row = page.getByRole('row').filter({ hasText: `E2E-GRPC-LEGACY-${SUFFIX}` });
    await expect(row).toHaveCount(1);
    await row.getByRole('button', { name: '编辑', exact: true }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('当前认证方式「header」解析器不支持', { exact: false })).toBeVisible();

    const authSelect = dialog.getByText('认证方式', { exact: true }).locator('..').getByRole('combobox');
    await authSelect.click();
    await expect(page.getByRole('option', { name: /header（旧配置，已不再支持）/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await dialog.getByRole('button', { name: '取消' }).click();
  });
});
