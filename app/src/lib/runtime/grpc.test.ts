import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { RuntimeCallError, callRuntime, checkRuntimeHealth } from './index';
import { encodeStructFields, decodeStruct } from './grpc';
import { resolveAuthHeaders } from './auth';
import { AUTH_TYPE_OPTIONS, SUPPORTED_AUTH_TYPES, type RuntimeDescriptor } from './types';

const PROTO_DIR = resolve(process.cwd(), 'src/lib/runtime/proto');
const LOADER_OPTIONS = { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true };

type AnyObj = Record<string, unknown>;
type UnaryHandler = (
  call: grpc.ServerUnaryCall<AnyObj, AnyObj>,
  callback: grpc.sendUnaryData<AnyObj>,
) => void;
type Implementation = Record<string, UnaryHandler>;

function loadService(file: string, path: string): grpc.ServiceDefinition {
  const pkg = grpc.loadPackageDefinition(
    protoLoader.loadSync(resolve(PROTO_DIR, file), LOADER_OPTIONS),
  ) as unknown as AnyObj;
  let cursor: AnyObj = pkg;
  for (const part of path.split('.')) cursor = cursor[part] as AnyObj;
  return (cursor as AnyObj).service as grpc.ServiceDefinition;
}

interface GrpcHandle {
  target: string;
  close: () => Promise<void>;
}

async function startGrpcServer(services: Array<{ definition: grpc.ServiceDefinition; implementation: Implementation }>): Promise<GrpcHandle> {
  const server = new grpc.Server();
  for (const s of services) {
    server.addService(s.definition, s.implementation as unknown as grpc.UntypedServiceImplementation);
  }
  const port = await new Promise<number>((resolvePort, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, boundPort) => {
      if (err) reject(err);
      else resolvePort(boundPort);
    });
  });
  // grpc-js >= 1.10 由 bindAsync 自动启动，无需再调用 server.start()
  return {
    target: `127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((done) => {
        server.forceShutdown();
        done();
      }),
  };
}

function makeRuntime(overrides: Partial<RuntimeDescriptor>): RuntimeDescriptor {
  return {
    id: 'rt_grpc_test',
    name: 'mock grpc runtime',
    type: 'grpc',
    base_url: 'grpc://127.0.0.1:1',
    method: 'POST',
    path_template: '',
    health_path: '',
    health_method: 'GET',
    auth_type: 'none',
    auth_ref: null,
    default_timeout_ms: 3000,
    max_retries: 0,
    headers: {},
    ...overrides,
  };
}

const runtimeDefinition = (): grpc.ServiceDefinition => loadService('runtime.proto', 'runtime.v1.Runtime');
const healthDefinition = (): grpc.ServiceDefinition => loadService('health.proto', 'grpc.health.v1.Health');

test('gRPC 适配器：成功调用、数值过滤（number/boolean/数字字符串）、runtimeType=grpc', async (t) => {
  const server = await startGrpcServer([
    {
      definition: runtimeDefinition(),
      implementation: {
        Invoke: (call, callback) => {
          const inputs = decodeStruct(call.request.inputs);
          callback(null, {
            outputs: {
              fields: encodeStructFields({
                y: Number(inputs.x ?? 0) * 2,
                flag: true,
                label: 'not-a-number',
                str: '3.5',
              }),
            },
            unit_warnings: ['unit auto'],
          });
        },
      },
    },
  ]);
  t.after(async () => await server.close());

  const result = await callRuntime({
    runtime: makeRuntime({ base_url: `grpc://${server.target}` }),
    body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: { x: 21 }, params: {} },
  });

  assert.equal(result.runtimeType, 'grpc');
  assert.equal(result.attempts, 1);
  assert.equal(result.httpStatus, grpc.status.OK);
  assert.deepEqual(result.outputs, { y: 42, flag: 1, str: 3.5 });
  assert.deepEqual(result.unitWarnings, ['unit auto']);
  assert.ok(result.latencyMs >= 0);
  assert.equal(typeof result.rawResponse, 'string');
});

test('gRPC 适配器：output_codes 缺字段 → MISSING_OUTPUT', async (t) => {
  const server = await startGrpcServer([
    {
      definition: runtimeDefinition(),
      implementation: { Invoke: (_call, callback) => callback(null, { outputs: { fields: encodeStructFields({ y: 1 }) } }) },
    },
  ]);
  t.after(async () => await server.close());

  await assert.rejects(
    () =>
      callRuntime({
        runtime: makeRuntime({ base_url: `grpc://${server.target}` }),
        body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
        outputCodes: ['y', 'z'],
      }),
    (e: unknown) => e instanceof RuntimeCallError && e.code === 'MISSING_OUTPUT' && /z/.test(e.message),
  );
});

test('gRPC 适配器：上游 error_code → HTTP_ERROR（保留业务码）', async (t) => {
  const server = await startGrpcServer([
    {
      definition: runtimeDefinition(),
      implementation: {
        Invoke: (_call, callback) =>
          callback(null, { outputs: { fields: {} }, error_code: 'BAD_INPUT', error_message: '输入超出量程' }),
      },
    },
  ]);
  t.after(async () => await server.close());

  await assert.rejects(
    () =>
      callRuntime({
        runtime: makeRuntime({ base_url: `grpc://${server.target}` }),
        body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
      }),
    (e: unknown) =>
      e instanceof RuntimeCallError && e.code === 'HTTP_ERROR' && e.displayCode === 'BAD_INPUT' && e.message === '输入超出量程',
  );
});

test('gRPC 适配器：bearer / apikey 透传到 metadata', async (t) => {
  process.env.TEST_GRPC_BEARER = 'grpc-secret-token';
  process.env.TEST_GRPC_APIKEY = 'grpc-api-key';
  const seen: Record<string, string | undefined> = {};
  const server = await startGrpcServer([
    {
      definition: runtimeDefinition(),
      implementation: {
        Invoke: (call, callback) => {
          seen.bearer = call.metadata.get('authorization')[0] as string | undefined;
          seen.apiKey = call.metadata.get('x-api-key')[0] as string | undefined;
          callback(null, { outputs: { fields: encodeStructFields({ y: 1 }) } });
        },
      },
    },
  ]);
  t.after(async () => {
    await server.close();
    delete process.env.TEST_GRPC_BEARER;
    delete process.env.TEST_GRPC_APIKEY;
  });

  await callRuntime({
    runtime: makeRuntime({
      base_url: `grpc://${server.target}`,
      auth_type: 'bearer',
      auth_ref: 'env:TEST_GRPC_BEARER',
    }),
    body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
  });
  assert.equal(seen.bearer, 'Bearer grpc-secret-token');

  await callRuntime({
    runtime: makeRuntime({
      base_url: `grpc://${server.target}`,
      auth_type: 'apikey',
      auth_ref: 'secret:TEST_GRPC_APIKEY',
    }),
    body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
  });
  assert.equal(seen.apiKey, 'grpc-api-key');
});

test('gRPC 适配器：DEADLINE_EXCEEDED → TIMEOUT（可直接重试）', async (t) => {
  const server = await startGrpcServer([
    { definition: runtimeDefinition(), implementation: { Invoke: () => { /* 永不回调，触发 deadline */ } } },
  ]);
  t.after(async () => await server.close());

  await assert.rejects(
    () =>
      callRuntime({
        runtime: makeRuntime({ base_url: `grpc://${server.target}`, default_timeout_ms: 200 }),
        body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
      }),
    (e: unknown) =>
      e instanceof RuntimeCallError && e.code === 'TIMEOUT' && e.retriable === true && /200ms/.test(e.message),
  );
});

test('gRPC 适配器：UNIMPLEMENTED → NOT_IMPLEMENTED', async (t) => {
  const server = await startGrpcServer([
    { definition: healthDefinition(), implementation: { Check: (_call, callback) => callback(null, { status: 'SERVING' }) } },
  ]);
  t.after(async () => await server.close());

  await assert.rejects(
    () =>
      callRuntime({
        runtime: makeRuntime({ base_url: `grpc://${server.target}` }),
        body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
      }),
    (e: unknown) => e instanceof RuntimeCallError && e.code === 'NOT_IMPLEMENTED' && /UNIMPLEMENTED/.test(e.message),
  );
});

test('gRPC 适配器：连接不可达 → NETWORK_ERROR', async (t) => {
  const temp = await startGrpcServer([{ definition: runtimeDefinition(), implementation: { Invoke: () => {} } }]);
  const deadTarget = temp.target;
  await temp.close();
  t.after(() => undefined);

  await assert.rejects(
    () =>
      callRuntime({
        runtime: makeRuntime({ base_url: `grpc://${deadTarget}`, default_timeout_ms: 500 }),
        body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
      }),
    (e: unknown) => e instanceof RuntimeCallError && e.code === 'NETWORK_ERROR' && e.retriable === true,
  );
});

test('gRPC 适配器：grpc_service 非法格式 → INVALID_CONFIG', async () => {
  await assert.rejects(
    () =>
      callRuntime({
        runtime: makeRuntime({ base_url: 'grpc://127.0.0.1:1' }),
        body: { model_code: 'MM-T', model_id: 'mm_t', version: 1, inputs: {}, params: {} },
        runtimeConfig: { grpc_service: 'not-a-service' },
      }),
    (e: unknown) => e instanceof RuntimeCallError && e.code === 'INVALID_CONFIG',
  );
});

test('gRPC 健康检查：SERVING → healthy；未实现 → not_implemented', async (t) => {
  const healthy = await startGrpcServer([
    { definition: healthDefinition(), implementation: { Check: (_call, callback) => callback(null, { status: 'SERVING' }) } },
  ]);
  const withoutHealth = await startGrpcServer([
    { definition: runtimeDefinition(), implementation: { Invoke: (_call, callback) => callback(null, { outputs: { fields: {} } }) } },
  ]);
  t.after(async () => {
    await healthy.close();
    await withoutHealth.close();
  });

  const ok = await checkRuntimeHealth(makeRuntime({ base_url: `grpc://${healthy.target}` }));
  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'healthy');
  assert.equal(ok.error_code, null);

  const missing = await checkRuntimeHealth(makeRuntime({ base_url: `grpc://${withoutHealth.target}` }));
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 'not_implemented');
  assert.equal(missing.error_code, 'NOT_IMPLEMENTED');
});

test('auth_type 选项与解析器一致：支持项可解析、header/mtls 不可用', async () => {
  process.env.TEST_AUTH_CONSISTENCY = 'token';
  try {
    for (const type of SUPPORTED_AUTH_TYPES) {
      const resolved = await resolveAuthHeaders(type, type === 'none' ? null : 'env:TEST_AUTH_CONSISTENCY');
      if (type === 'none') {
        assert.deepEqual(resolved.headers, {});
      } else {
        assert.ok(Object.keys(resolved.headers).length > 0, `${type} 应生成鉴权头`);
        assert.ok(resolved.secrets.includes('token'), `${type} 应把密钥加入脱敏列表`);
      }
    }

    await assert.rejects(
      resolveAuthHeaders('header', 'env:TEST_AUTH_CONSISTENCY'),
      (e: unknown) => e instanceof RuntimeCallError && e.code === 'AUTH_UNSUPPORTED',
    );
    await assert.rejects(
      resolveAuthHeaders('mtls', 'env:TEST_AUTH_CONSISTENCY'),
      (e: unknown) => e instanceof RuntimeCallError && e.code === 'AUTH_UNSUPPORTED' && /暂未实现/.test(e.message),
    );
  } finally {
    delete process.env.TEST_AUTH_CONSISTENCY;
  }

  const values = AUTH_TYPE_OPTIONS.map((o) => o.value);
  for (const type of SUPPORTED_AUTH_TYPES) assert.ok(values.includes(type), `页面缺少选项 ${type}`);
  assert.equal(values.includes('header'), false, '页面不应再提供 header 选项');
  assert.equal(AUTH_TYPE_OPTIONS.find((o) => o.value === 'mtls')?.disabled, true);
});
