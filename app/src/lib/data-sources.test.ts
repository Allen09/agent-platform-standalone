import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  DataSourceError,
  NON_NETWORK_TEST_MESSAGE,
  fetchDataSourceValues,
  isNonNetworkProvider,
  mergeSourceInputs,
  noNetworkProviderTestResult,
  normalizeDataSourceNetworkFields,
  validateDataSourceConfig,
  validateSourceValues,
} from './data-sources';

interface MockHandle {
  url: string;
  close: () => Promise<void>;
}

function startMock(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void | Promise<void>,
): Promise<MockHandle> {
  const server = createServer(async (req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    await new Promise<void>((resolve) => {
      req.on('end', () => resolve());
      req.on('error', () => resolve());
    });
    try {
      await handler(req, body, res);
    } finally {
      if (!res.writableEnded) res.end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function httpSource(baseUrl: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'ds_http',
    name: 'http source',
    provider: 'http',
    base_url: baseUrl,
    method: 'GET',
    path_template: '/data',
    auth_type: 'none',
    auth_ref: null,
    timeout_ms: 3000,
    max_retries: 0,
    field_mapping: {},
    enabled: true,
    ...overrides,
  };
}

test('http provider：成功路径 + 字段映射 + 数值转换', async (t) => {
  const mock = await startMock((_req, _body, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: { t_in: '1512.5', t_out: 1498, heat_loss: '12.3' } }));
  });
  t.after(async () => {
    await mock.close();
  });

  const result = await fetchDataSourceValues(
    httpSource(mock.url, {
      field_mapping: { T_in: 'data.t_in', T_out: 'data.t_out', heat_loss_coef: 'data.heat_loss' },
    }),
  );
  assert.equal(result.provider, 'http');
  assert.equal(result.values.T_in, 1512.5);
  assert.equal(result.values.T_out, 1498);
  assert.equal(result.values.heat_loss_coef, 12.3);
  assert.ok(result.raw_response && result.raw_response.includes('t_in'));
});

test('http provider：非 2xx 明确失败', async (t) => {
  const mock = await startMock((_req, _body, res) => {
    res.statusCode = 500;
    res.end('boom');
  });
  t.after(async () => {
    await mock.close();
  });

  await assert.rejects(fetchDataSourceValues(httpSource(mock.url)), (e: unknown) => {
    assert.ok(e instanceof DataSourceError);
    assert.equal(e.code, 'HTTP_ERROR');
    assert.equal(e.status, 502);
    return true;
  });
});

test('http provider：超时返回 TIMEOUT，不挂死', async (t) => {
  const mock = await startMock(async (_req, _body, res) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    res.end(JSON.stringify({ data: { x: 1 } }));
  });
  t.after(async () => {
    await mock.close();
  });

  const started = Date.now();
  await assert.rejects(
    fetchDataSourceValues(httpSource(mock.url, { timeout_ms: 100 })),
    (e: unknown) => {
      assert.ok(e instanceof DataSourceError);
      assert.equal(e.code, 'TIMEOUT');
      assert.equal(e.status, 504);
      return true;
    },
  );
  assert.ok(Date.now() - started < 1500);
});

test('http provider：字段缺失明确失败', async (t) => {
  const mock = await startMock((_req, _body, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: { t_in: 1500 } }));
  });
  t.after(async () => {
    await mock.close();
  });

  await assert.rejects(
    fetchDataSourceValues(httpSource(mock.url, { field_mapping: { T_out: 'data.t_out' } })),
    (e: unknown) => {
      assert.ok(e instanceof DataSourceError);
      assert.equal(e.code, 'MISSING_FIELD');
      return true;
    },
  );
});

test('MES/L1/实时库：仅注册位，立即返回 NOT_IMPLEMENTED（不等待超时）', async () => {
  const started = Date.now();
  for (const provider of ['mes_l1', 'realtime_db']) {
    await assert.rejects(
      fetchDataSourceValues({ id: 'ds_x', name: 'x', provider, enabled: true }),
      (e: unknown) => {
        assert.ok(e instanceof DataSourceError);
        assert.equal(e.code, 'NOT_IMPLEMENTED');
        assert.equal(e.status, 501);
        return true;
      },
    );
  }
  assert.ok(Date.now() - started < 200);
});

test('manual / workflow provider：直接使用调用方提供的值', async () => {
  const manual = await fetchDataSourceValues(
    { id: 'ds_m', name: 'm', provider: 'manual' },
    { values: { T_in: 1500 } },
  );
  assert.deepEqual(manual.values, { T_in: 1500 });
  const workflow = await fetchDataSourceValues(
    { id: 'ds_w', name: 'w', provider: 'workflow' },
    { values: { T_in: 1480 } },
  );
  assert.deepEqual(workflow.values, { T_in: 1480 });
});

// ========== workflow provider：节点上下文取值 ==========

test('workflow provider：有节点上下文时按 field_mapping（变量编码 → 上下文路径）取值', async () => {
  const result = await fetchDataSourceValues(
    {
      id: 'ds_w',
      name: 'w',
      provider: 'workflow',
      field_mapping: { temperature: 'start_1.temperature', heat_loss_coef: 'upstream.y' },
    },
    {
      context: {
        start_1: { temperature: '1600', ratio: 0.05 },
        upstream: { y: 0.05 },
      },
    },
  );
  assert.equal(result.provider, 'workflow');
  // 字符串数字归一为数值
  assert.deepEqual(result.values, { temperature: 1600, heat_loss_coef: 0.05 });
  assert.equal(result.raw_response, null);
});

test('workflow provider：未配置 field_mapping 时按变量编码同名取值，上下文缺失用 values 兜底', async () => {
  const result = await fetchDataSourceValues(
    { id: 'ds_w', name: 'w', provider: 'workflow', field_mapping: {} },
    {
      context: { temperature: 1600, sys: { query: '' } },
      codes: ['temperature', 'heat_loss_coef'],
      values: { heat_loss_coef: 0.05 },
    },
  );
  assert.deepEqual(result.values, { temperature: 1600, heat_loss_coef: 0.05 });
});

test('workflow provider：上下文取不到映射路径时明确 MISSING_FIELD 并带缺失路径', async () => {
  await assert.rejects(
    fetchDataSourceValues(
      { id: 'ds_w', name: 'w', provider: 'workflow', field_mapping: { temperature: 'start_1.temperature' } },
      { context: { start_1: {} } },
    ),
    (e: unknown) => {
      assert.ok(e instanceof DataSourceError);
      assert.equal(e.code, 'MISSING_FIELD');
      assert.equal(e.status, 502);
      assert.ok(e.message.includes('start_1.temperature'), e.message);
      return true;
    },
  );
});

test('manual provider：即使传入节点上下文也只认 values', async () => {
  const result = await fetchDataSourceValues(
    { id: 'ds_m', name: 'm', provider: 'manual', field_mapping: { temperature: 'start_1.temperature' } },
    { context: { start_1: { temperature: 1600 } }, values: { temperature: 1700 } },
  );
  assert.deepEqual(result.values, { temperature: 1700 });
});

test('workflow provider：无节点上下文（HTTP invoke / 试算）时与 manual 一致，不报错', async () => {
  const result = await fetchDataSourceValues(
    { id: 'ds_w', name: 'w', provider: 'workflow', field_mapping: { temperature: 'start_1.temperature' } },
    { values: { temperature: 1600, heat_loss_coef: 0.05 } },
  );
  assert.deepEqual(result.values, { temperature: 1600, heat_loss_coef: 0.05 });
});

// ========== 非网络 provider：网络类字段忽略 ==========

test('非网络 provider：网络类字段归一为默认值，http 保持原样', () => {
  const full = {
    name: 'm',
    provider: 'manual',
    description: 'desc',
    base_url: 'http://10.0.0.20:8080',
    method: 'POST',
    path_template: '/data',
    auth_type: 'bearer',
    auth_ref: 'env:TOKEN',
    timeout_ms: 999999,
    max_retries: 5,
    field_mapping: { temperature: 'data.T_in' },
  };
  for (const provider of ['manual', 'workflow']) {
    const normalized = normalizeDataSourceNetworkFields({ ...full, provider });
    assert.equal(normalized.base_url, null);
    assert.equal(normalized.method, 'GET');
    assert.equal(normalized.path_template, null);
    assert.equal(normalized.auth_type, 'none');
    assert.equal(normalized.auth_ref, null);
    assert.equal(normalized.timeout_ms, 5000);
    assert.equal(normalized.max_retries, 0);
    // 非网络类字段保留
    assert.equal(normalized.name, 'm');
    assert.equal(normalized.description, 'desc');
    assert.deepEqual(normalized.field_mapping, { temperature: 'data.T_in' });
  }

  const http = normalizeDataSourceNetworkFields({
    name: 'h',
    provider: 'http',
    base_url: 'http://10.0.0.20:8080',
    method: 'POST',
    timeout_ms: 1200,
  });
  assert.equal(http.base_url, 'http://10.0.0.20:8080');
  assert.equal(http.method, 'POST');
  assert.equal(http.timeout_ms, 1200);

  assert.equal(isNonNetworkProvider('manual'), true);
  assert.equal(isNonNetworkProvider('workflow'), true);
  assert.equal(isNonNetworkProvider('http'), false);
});

test('配置校验：manual/workflow 跳过网络类字段，http 仍要求 base_url', () => {
  for (const provider of ['manual', 'workflow']) {
    const errors = validateDataSourceConfig({
      name: `${provider}-ok`,
      provider,
      base_url: '',
      method: 'TRACE',
      auth_ref: 'plain:secret',
      timeout_ms: 999999,
      max_retries: -1,
    });
    assert.deepEqual(errors, []);
  }

  const httpErrors = validateDataSourceConfig({ name: 'h', provider: 'http' });
  assert.ok(httpErrors.some((e) => e.includes('base_url')));
  const httpBadTimeout = validateDataSourceConfig({
    name: 'h',
    provider: 'http',
    base_url: 'https://example.com',
    timeout_ms: 999999,
  });
  assert.ok(httpBadTimeout.some((e) => e.includes('timeout_ms')));
});

test('/test 结果：manual/workflow 返回 NO_NETWORK_PROVIDER + not_applicable，不伪造连接成功', () => {
  for (const provider of ['manual', 'workflow']) {
    const result = noNetworkProviderTestResult(provider);
    assert.equal(result.ok, false);
    assert.equal(result.provider, provider);
    assert.equal(result.status, 'not_applicable');
    assert.equal(result.error_code, 'NO_NETWORK_PROVIDER');
    assert.equal(result.error, NON_NETWORK_TEST_MESSAGE);
    assert.deepEqual(result.values, {});
    assert.equal(result.raw_response, null);
  }
});

test('validateSourceValues：未传/对象合法，非对象明确报错', () => {
  assert.equal(validateSourceValues(undefined), null);
  assert.equal(validateSourceValues(null), null);
  assert.equal(validateSourceValues({ temperature: 1600 }), null);
  assert.ok(validateSourceValues('{"temperature":1600}')?.includes('JSON 对象'));
  assert.ok(validateSourceValues([1600])?.includes('JSON 对象'));
  assert.ok(validateSourceValues(1600)?.includes('JSON 对象'));
});

test('配置校验：http 必填项、明文密钥与字段映射', () => {
  const errors = validateDataSourceConfig({
    name: 'bad',
    provider: 'http',
    base_url: 'not-a-url',
    auth_ref: 'plain:secret',
    field_mapping: { T_in: '' },
  });
  assert.ok(errors.some((e) => e.includes('base_url')));
  assert.ok(errors.some((e) => e.includes('auth_ref')));
  assert.ok(errors.some((e) => e.includes('field_mapping')));

  const okErrors = validateDataSourceConfig({
    name: 'ok',
    provider: 'http',
    base_url: 'https://example.com',
    method: 'GET',
    auth_ref: 'env:DATA_SOURCE_TOKEN',
    timeout_ms: 5000,
    field_mapping: { T_in: 'data.t_in' },
  });
  assert.deepEqual(okErrors, []);
});

test('配置校验：workflow 字段映射形状（合法 / 非法），manual 忽略', () => {
  // 合法映射与空映射
  assert.deepEqual(
    validateDataSourceConfig({
      name: 'wf',
      provider: 'workflow',
      field_mapping: { temperature: 'start_1.temperature', heat_loss_coef: 'start_1.ratio' },
    }),
    [],
  );
  assert.deepEqual(validateDataSourceConfig({ name: 'wf', provider: 'workflow', field_mapping: {} }), []);

  // 非对象 / 数组 / null
  const badObject = validateDataSourceConfig({
    name: 'wf',
    provider: 'workflow',
    field_mapping: ['x'] as unknown as Record<string, string>,
  });
  assert.ok(badObject.some((e) => e.includes('field_mapping')));
  const badNull = validateDataSourceConfig({
    name: 'wf',
    provider: 'workflow',
    field_mapping: null as unknown as Record<string, string>,
  });
  assert.ok(badNull.some((e) => e.includes('field_mapping')));

  // 空值 / 非字符串值
  const badEmpty = validateDataSourceConfig({ name: 'wf', provider: 'workflow', field_mapping: { temperature: '' } });
  assert.ok(badEmpty.some((e) => e.includes('field_mapping 条目非法')));
  const badNumber = validateDataSourceConfig({
    name: 'wf',
    provider: 'workflow',
    field_mapping: { temperature: 1600 as unknown as string },
  });
  assert.ok(badNumber.some((e) => e.includes('field_mapping 条目非法')));

  // manual 传 mapping 不报错（保存行为保持不变）
  assert.deepEqual(
    validateDataSourceConfig({
      name: 'm',
      provider: 'manual',
      field_mapping: { temperature: 'start_1.temperature' },
    }),
    [],
  );
});

// ========== 合并优先级（invoke / 试算 / 工作流节点共用） ==========

test('mergeSourceInputs：手工输入覆盖数据源值，未覆盖的保留数据源值', () => {
  const fetched = { temperature: 1650, ratio: 0.06 };
  // 只补一个手工值：另一个仍来自数据源
  assert.deepEqual(mergeSourceInputs(fetched, { temperature: 1700 }), { temperature: 1700, ratio: 0.06 });
  // 完全不用数据源值
  assert.deepEqual(mergeSourceInputs(fetched, { temperature: 1600, ratio: 0.05 }), {
    temperature: 1600,
    ratio: 0.05,
  });
  // 无手工输入时原样使用数据源值
  assert.deepEqual(mergeSourceInputs(fetched, {}), fetched);
  // 不修改入参
  assert.deepEqual(fetched, { temperature: 1650, ratio: 0.06 });
});

