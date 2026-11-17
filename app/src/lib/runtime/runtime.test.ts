import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { RuntimeCallError, callRuntime, checkRuntimeHealth } from './index';
import type { RuntimeDescriptor } from './types';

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

function makeRuntime(overrides: Partial<RuntimeDescriptor>): RuntimeDescriptor {
  return {
    id: 'rt_test',
    name: 'mock runtime',
    type: 'rest',
    base_url: 'http://127.0.0.1:1',
    method: 'POST',
    path_template: '/predict',
    health_path: '/health',
    health_method: 'GET',
    auth_type: 'none',
    auth_ref: null,
    default_timeout_ms: 3000,
    max_retries: 0,
    headers: {},
    ...overrides,
  };
}

test('REST 适配器：成功调用、鉴权头正确、输出解析', async (t) => {
  process.env.TEST_RUNTIME_TOKEN = 'super-secret-token';
  let seenAuth = '';
  let seenPath = '';
  const mock = await startMock((req, body, res) => {
    seenAuth = String(req.headers.authorization ?? '');
    seenPath = String(req.url ?? '');
    const parsed = JSON.parse(body) as { inputs: Record<string, number> };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ outputs: { y: parsed.inputs.x * 2 }, unit_warnings: ['unit auto'] }));
  });
  t.after(async () => {
    await mock.close();
    delete process.env.TEST_RUNTIME_TOKEN;
  });

  const result = await callRuntime({
    runtime: makeRuntime({
      base_url: mock.url,
      auth_type: 'bearer',
      auth_ref: 'env:TEST_RUNTIME_TOKEN',
    }),
    body: { model_code: 'MM-1', model_id: 'mm_1', version: 1, inputs: { x: 10 }, params: {} },
    outputCodes: ['y'],
  });

  assert.equal(seenPath, '/predict');
  assert.equal(seenAuth, 'Bearer super-secret-token');
  assert.equal(result.outputs.y, 20);
  assert.equal(result.httpStatus, 200);
  assert.equal(result.attempts, 1);
  assert.equal(result.runtimeType, 'rest');
  assert.deepEqual(result.unitWarnings, ['unit auto']);
  assert.ok(result.rawResponse.includes('"y":20'));
});

test('REST 适配器：5xx 按 max_retries 重试后成功', async (t) => {
  let calls = 0;
  const mock = await startMock((_req, _body, res) => {
    calls += 1;
    res.setHeader('Content-Type', 'application/json');
    if (calls < 3) {
      res.statusCode = 503;
      res.end(JSON.stringify({ error_code: 'E_BUSY', msg: 'busy' }));
      return;
    }
    res.end(JSON.stringify({ data: { outputs: { y: 7.5 } } }));
  });
  t.after(async () => {
    await mock.close();
  });

  const result = await callRuntime({
    runtime: makeRuntime({ base_url: mock.url, max_retries: 2 }),
    body: { inputs: {}, params: {} },
    outputCodes: ['y'],
    retryDelayMs: 10,
  });
  assert.equal(result.outputs.y, 7.5);
  assert.equal(result.attempts, 3);
  assert.equal(calls, 3);
});

test('REST 适配器：超时返回 TIMEOUT，不会挂死', async (t) => {
  const mock = await startMock(async (_req, _body, res) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    res.end(JSON.stringify({ outputs: { y: 1 } }));
  });
  t.after(async () => {
    await mock.close();
  });

  const started = Date.now();
  await assert.rejects(
    callRuntime({
      runtime: makeRuntime({ base_url: mock.url, max_retries: 0 }),
      body: { inputs: {}, params: {} },
      outputCodes: ['y'],
      timeoutMs: 80,
    }),
    (e: unknown) => {
      assert.ok(e instanceof RuntimeCallError);
      assert.equal(e.code, 'TIMEOUT');
      return true;
    },
  );
  assert.ok(Date.now() - started < 1500, '超时应快速返回');
});

test('REST 适配器：非 2xx 错误码与脱敏（不泄露鉴权密钥）', async (t) => {
  process.env.TEST_RUNTIME_TOKEN = 'token-should-not-leak';
  const mock = await startMock((req, _body, res) => {
    res.statusCode = 401;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error_code: 'E_AUTH', msg: `bad ${String(req.headers.authorization ?? '')}` }));
  });
  t.after(async () => {
    await mock.close();
    delete process.env.TEST_RUNTIME_TOKEN;
  });

  await assert.rejects(
    callRuntime({
      runtime: makeRuntime({
        base_url: mock.url,
        auth_type: 'bearer',
        auth_ref: 'env:TEST_RUNTIME_TOKEN',
      }),
      body: { inputs: {}, params: {} },
      outputCodes: ['y'],
    }),
    (e: unknown) => {
      assert.ok(e instanceof RuntimeCallError);
      assert.equal(e.code, 'HTTP_ERROR');
      assert.equal(e.httpStatus, 401);
      assert.equal(e.serverErrorCode, 'E_AUTH');
      assert.ok(!e.message.includes('token-should-not-leak'), `错误信息泄露了密钥：${e.message}`);
      return true;
    },
  );
});

test('REST 适配器：缺少输出字段返回 MISSING_OUTPUT', async (t) => {
  const mock = await startMock((_req, _body, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ outputs: { other: 1 } }));
  });
  t.after(async () => {
    await mock.close();
  });
  await assert.rejects(
    callRuntime({
      runtime: makeRuntime({ base_url: mock.url }),
      body: { inputs: {}, params: {} },
      outputCodes: ['y'],
    }),
    (e: unknown) => {
      assert.ok(e instanceof RuntimeCallError);
      assert.equal(e.code, 'MISSING_OUTPUT');
      return true;
    },
  );
});

test('gRPC 适配器：已实现，不可达目标映射 NETWORK_ERROR', async () => {
  await assert.rejects(
    callRuntime({
      runtime: makeRuntime({ type: 'grpc', base_url: 'grpc://127.0.0.1:1' }),
      body: { inputs: {}, params: {} },
    }),
    (e: unknown) => {
      assert.ok(e instanceof RuntimeCallError);
      assert.equal(e.code, 'NETWORK_ERROR');
      return true;
    },
  );

  const health = await checkRuntimeHealth(makeRuntime({ type: 'grpc', base_url: 'grpc://127.0.0.1:1' }));
  assert.equal(health.ok, false);
  assert.equal(health.status, 'unhealthy');
  assert.equal(health.error_code, 'NETWORK_ERROR');
});

test('auth_ref：禁止明文/非法引用', async () => {
  await assert.rejects(
    callRuntime({
      runtime: makeRuntime({ auth_type: 'bearer', auth_ref: 'plain:my-secret' }),
      body: { inputs: {}, params: {} },
    }),
    (e: unknown) => {
      assert.ok(e instanceof RuntimeCallError);
      assert.equal(e.code, 'AUTH_REF_UNRESOLVED');
      assert.ok(!e.message.includes('my-secret'));
      return true;
    },
  );
});

test('健康检查：2xx 判定健康并返回延迟', async (t) => {
  const mock = await startMock((_req, _body, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  t.after(async () => {
    await mock.close();
  });
  const health = await checkRuntimeHealth(makeRuntime({ base_url: mock.url }));
  assert.equal(health.ok, true);
  assert.equal(health.status, 'healthy');
  assert.equal(health.http_status, 200);
  assert.ok((health.latency_ms ?? 0) >= 0);
});
