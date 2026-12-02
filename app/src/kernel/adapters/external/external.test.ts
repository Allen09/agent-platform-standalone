import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { once } from 'node:events';
import {
  ExternalAdapterError,
  EXTERNAL_ERROR_CODE,
  assertNoPlaintextSecrets,
  resolveCredentialRef,
  type ExternalConnectionRecord,
} from './contract';
import { HttpExternalAdapter } from './http';
import { ModbusTcpAdapter } from './modbus';
import { validateToolAdapter } from '../tool-adapter';

function conn(overrides: Partial<ExternalConnectionRecord>): ExternalConnectionRecord {
  return {
    id: 'conn-1',
    tenantId: 't-test',
    key: 'ext.mock',
    protocol: 'http',
    config: {},
    credentialRef: null,
    description: null,
    enabled: true,
    ...overrides,
  };
}

async function listen(server: Server | TcpServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** 临时占用并释放一个端口，用于制造「连接被拒绝」 */
async function closedPort(): Promise<number> {
  const server = createTcpServer();
  const port = await listen(server);
  server.close();
  await once(server, 'close');
  return port;
}

async function startHttpMock(): Promise<{ port: number; server: Server; seenAuth: string[] }> {
  const seenAuth: string[] = [];
  const server = createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization ?? ''));
    const path = req.url ?? '/';
    if (path.startsWith('/slow')) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }, 500);
      return;
    }
    if (path.startsWith('/reject')) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'forbidden' }));
      return;
    }
    if (path.startsWith('/bad-schema')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: 'yes', value: 'not-a-number' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, value: 42, nested: { id: 'a-1' } }));
  });
  const port = await listen(server);
  return { port, server, seenAuth };
}

async function startModbusMock(): Promise<{
  port: number;
  server: TcpServer;
  registers: Map<number, number>;
  setMode: (mode: 'normal' | 'exception' | 'malformed' | 'silent' | 'ignore-write') => void;
}> {
  const registers = new Map<number, number>();
  let mode: 'normal' | 'exception' | 'malformed' | 'silent' | 'ignore-write' = 'normal';
  const server = createTcpServer((socket: Socket) => {
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 6) {
        const length = buffered.readUInt16BE(4);
        if (buffered.length < 6 + length) return;
        const tx = buffered.readUInt16BE(0);
        const unit = buffered.readUInt8(6);
        const pdu = Buffer.from(buffered.subarray(7, 6 + length));
        buffered = buffered.subarray(6 + length);
        if (mode === 'silent') return;
        const send = (responsePdu: Buffer, protocolId = 0) => {
          const header = Buffer.alloc(7);
          header.writeUInt16BE(tx, 0);
          header.writeUInt16BE(protocolId, 2);
          header.writeUInt16BE(responsePdu.length + 1, 4);
          header.writeUInt8(unit, 6);
          socket.write(Buffer.concat([header, responsePdu]));
        };
        if (mode === 'exception') {
          send(Buffer.from([pdu[0] | 0x80, 2]));
          continue;
        }
        if (mode === 'malformed') {
          // 协议标识非 0：合法的 TCP 帧但协议层不成立
          send(Buffer.from([pdu[0], 0, 0, 0, 0]), 1);
          continue;
        }
        const fc = pdu[0];
        if (fc === 3) {
          const address = pdu.readUInt16BE(1);
          const count = pdu.readUInt16BE(3);
          const response = Buffer.alloc(2 + count * 2);
          response.writeUInt8(3, 0);
          response.writeUInt8(count * 2, 1);
          for (let i = 0; i < count; i += 1) {
            response.writeUInt16BE(registers.get(address + i) ?? 0, 2 + i * 2);
          }
          send(response);
        } else if (fc === 6) {
          const address = pdu.readUInt16BE(1);
          if (mode !== 'ignore-write') registers.set(address, pdu.readUInt16BE(3));
          send(Buffer.from([6, pdu[1], pdu[2], pdu[3], pdu[4]]));
        } else if (fc === 16) {
          const address = pdu.readUInt16BE(1);
          const count = pdu.readUInt16BE(3);
          if (mode !== 'ignore-write') {
            for (let i = 0; i < count; i += 1) {
              registers.set(address + i, pdu.readUInt16BE(6 + i * 2));
            }
          }
          send(Buffer.from([16, pdu[1], pdu[2], pdu[3], pdu[4]]));
        }
      }
    });
  });
  const port = await listen(server);
  return { port, server, registers, setMode: (m) => { mode = m; } };
}

test('external: 错误分类映射到五个稳定错误码', () => {
  assert.deepEqual(EXTERNAL_ERROR_CODE, {
    unreachable: 'ADAPTER_UNREACHABLE',
    timeout: 'ADAPTER_TIMEOUT',
    protocol: 'ADAPTER_PROTOCOL_ERROR',
    rejected: 'ADAPTER_REJECTED',
    schema: 'ADAPTER_SCHEMA_MISMATCH',
    config: 'ADAPTER_CONFIG_INVALID',
  });
  const err = new ExternalAdapterError('timeout', 'x');
  assert.equal(err.code, 'ADAPTER_TIMEOUT');
  assert.equal(err.status, 504);
  assert.equal(err.details?.failure_kind, 'timeout');
});

test('external: 凭据只允许 env:/secret: 引用，明文与缺失环境变量都拒绝', async () => {
  await assert.rejects(
    () => resolveCredentialRef('secret-plaintext'),
    (err: unknown) => {
      assert.ok(err instanceof ExternalAdapterError);
      assert.equal(err.failure, 'config');
      assert.equal(err.code, 'ADAPTER_CONFIG_INVALID');
      return true;
    },
  );
  await assert.rejects(() => resolveCredentialRef('env:EXT_TEST_MISSING_TOKEN'), /未设置/);
  process.env.EXT_TEST_TOKEN = 'token-value';
  assert.equal(await resolveCredentialRef('env:EXT_TEST_TOKEN'), 'token-value');
});

test('external: 连接参数里的明文凭据被拒绝，env: 引用放行', () => {
  assert.throws(
    () => assertNoPlaintextSecrets({ auth: { password: 'p@ss' } }),
    /明文凭据/,
  );
  assert.doesNotThrow(() => assertNoPlaintextSecrets({ auth: { password: 'env:DB_PASSWORD' } }));
  assert.doesNotThrow(() => assertNoPlaintextSecrets({ base_url: 'http://127.0.0.1:1', timeout_ms: 1000 }));
});

test('external: 准入拒绝不合法的外部声明', () => {
  assert.match(
    validateToolAdapter('demo', 't1', { kind: 'external', operation: 'read', request: {} })?.message ?? '',
    /connection_ref/,
  );
  assert.match(
    validateToolAdapter('demo', 't1', {
      kind: 'external',
      connection_ref: 'ext.ok',
      operation: 'write',
      request: { function: 6, address: 1, values: [1] },
    })?.message ?? '',
    /readback_request/,
  );
  assert.equal(
    validateToolAdapter('demo', 't1', {
      kind: 'external',
      connection_ref: 'ext.ok',
      operation: 'read',
      request: { function: 7, address: 1 },
    })?.message.includes('function'),
    true,
  );
  assert.equal(
    validateToolAdapter('demo', 't1', {
      kind: 'external',
      connection_ref: 'ext.ok',
      operation: 'read',
      request: { function: 3, address: 1, count: 2, expect: { fields: { ok: 'boolean' } } },
    }),
    null,
  );
});

test('http: 读取成功并按声明校验返回结构（含鉴权引用）', async () => {
  process.env.EXT_TEST_TOKEN = 'token-value';
  const mock = await startHttpMock();
  try {
    const adapter = new HttpExternalAdapter(
      conn({
        config: {
          base_url: `http://127.0.0.1:${mock.port}`,
          allow_private_host: true,
          auth: { type: 'bearer' },
          health_path: '/ok',
        },
        credentialRef: 'env:EXT_TEST_TOKEN',
      }),
      await resolveCredentialRef('env:EXT_TEST_TOKEN'),
    );
    const result = await adapter.execute(
      'read',
      { path: '/ok', expect: { status: [200], json: true, fields: { ok: 'boolean', value: 'integer', 'nested.id': 'string' } } },
      { timeoutMs: 2000, operation: 'read' },
    );
    assert.equal(result.status, 'ok');
    assert.equal(result.data.status_code, 200);
    assert.equal((result.data.body as Record<string, unknown>).value, 42);
    assert.equal(mock.seenAuth[0], 'Bearer token-value');
  } finally {
    mock.server.close();
  }
});

test('http: 返回结构不符 → ADAPTER_SCHEMA_MISMATCH', async () => {
  const mock = await startHttpMock();
  try {
    const adapter = new HttpExternalAdapter(
      conn({ config: { base_url: `http://127.0.0.1:${mock.port}`, allow_private_host: true } }),
      null,
    );
    await assert.rejects(
      adapter.execute(
        'read',
        { path: '/bad-schema', expect: { fields: { value: 'number' } } },
        { timeoutMs: 2000, operation: 'read' },
      ),
      (err: unknown) => err instanceof ExternalAdapterError && err.code === 'ADAPTER_SCHEMA_MISMATCH',
    );
  } finally {
    mock.server.close();
  }
});

test('http: 对端拒绝 → ADAPTER_REJECTED', async () => {
  const mock = await startHttpMock();
  try {
    const adapter = new HttpExternalAdapter(
      conn({ config: { base_url: `http://127.0.0.1:${mock.port}`, allow_private_host: true } }),
      null,
    );
    await assert.rejects(
      adapter.execute('read', { path: '/reject' }, { timeoutMs: 2000, operation: 'read' }),
      (err: unknown) => err instanceof ExternalAdapterError && err.code === 'ADAPTER_REJECTED',
    );
  } finally {
    mock.server.close();
  }
});

test('http: 超时 → ADAPTER_TIMEOUT', async () => {
  const mock = await startHttpMock();
  try {
    const adapter = new HttpExternalAdapter(
      conn({ config: { base_url: `http://127.0.0.1:${mock.port}`, allow_private_host: true } }),
      null,
    );
    await assert.rejects(
      adapter.execute('read', { path: '/slow' }, { timeoutMs: 120, operation: 'read' }),
      (err: unknown) => err instanceof ExternalAdapterError && err.code === 'ADAPTER_TIMEOUT',
    );
  } finally {
    mock.server.close();
  }
});

test('http: 连接不通 → ADAPTER_UNREACHABLE', async () => {
  const port = await closedPort();
  const adapter = new HttpExternalAdapter(
    conn({ config: { base_url: `http://127.0.0.1:${port}`, allow_private_host: true } }),
    null,
  );
  await assert.rejects(
    adapter.execute('read', { path: '/' }, { timeoutMs: 1000, operation: 'read' }),
    (err: unknown) => err instanceof ExternalAdapterError && err.code === 'ADAPTER_UNREACHABLE',
  );
});

test('modbus: FC3 读取成功', async () => {
  const mock = await startModbusMock();
  mock.registers.set(10, 111);
  mock.registers.set(11, 222);
  try {
    const adapter = new ModbusTcpAdapter(
      conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port: mock.port, allow_private_host: true } }),
    );
    const result = await adapter.execute(
      'read',
      { function: 3, address: 10, count: 2 },
      { timeoutMs: 2000, operation: 'read' },
    );
    assert.deepEqual(result.data.registers, [111, 222]);
  } finally {
    mock.server.close();
  }
});

test('modbus: FC6 写入并回读校验', async () => {
  const mock = await startModbusMock();
  try {
    const adapter = new ModbusTcpAdapter(
      conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port: mock.port, allow_private_host: true } }),
    );
    const result = await adapter.execute(
      'write',
      { function: 6, address: 20, values: [1234], verify: true },
      { timeoutMs: 2000, operation: 'write' },
    );
    assert.equal(result.data.verified, true);
    assert.deepEqual(result.data.observed, [1234]);
    assert.equal(mock.registers.get(20), 1234);
  } finally {
    mock.server.close();
  }
});

test('modbus: 写入后回读不一致 → ADAPTER_REJECTED（reason=readback_mismatch）', async () => {
  const mock = await startModbusMock();
  mock.setMode('ignore-write');
  try {
    const adapter = new ModbusTcpAdapter(
      conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port: mock.port, allow_private_host: true } }),
    );
    await assert.rejects(
      adapter.execute(
        'write',
        { function: 6, address: 30, values: [9], verify: true },
        { timeoutMs: 2000, operation: 'write' },
      ),
      (err: unknown) =>
        err instanceof ExternalAdapterError &&
        err.code === 'ADAPTER_REJECTED' &&
        (err.details as Record<string, unknown>)?.reason === 'readback_mismatch',
    );
  } finally {
    mock.server.close();
  }
});

test('modbus: 异常码 → ADAPTER_REJECTED', async () => {
  const mock = await startModbusMock();
  mock.setMode('exception');
  try {
    const adapter = new ModbusTcpAdapter(
      conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port: mock.port, allow_private_host: true } }),
    );
    await assert.rejects(
      adapter.execute('read', { function: 3, address: 0, count: 1 }, { timeoutMs: 2000, operation: 'read' }),
      (err: unknown) =>
        err instanceof ExternalAdapterError &&
        err.code === 'ADAPTER_REJECTED' &&
        (err.details as Record<string, unknown>)?.exception_code === 2,
    );
  } finally {
    mock.server.close();
  }
});

test('modbus: 帧协议不成立 → ADAPTER_PROTOCOL_ERROR', async () => {
  const mock = await startModbusMock();
  mock.setMode('malformed');
  try {
    const adapter = new ModbusTcpAdapter(
      conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port: mock.port, allow_private_host: true } }),
    );
    await assert.rejects(
      adapter.execute('read', { function: 3, address: 0, count: 1 }, { timeoutMs: 2000, operation: 'read' }),
      (err: unknown) => err instanceof ExternalAdapterError && err.code === 'ADAPTER_PROTOCOL_ERROR',
    );
  } finally {
    mock.server.close();
  }
});

test('modbus: 超时 → ADAPTER_TIMEOUT', async () => {
  const mock = await startModbusMock();
  mock.setMode('silent');
  try {
    const adapter = new ModbusTcpAdapter(
      conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port: mock.port, allow_private_host: true } }),
    );
    await assert.rejects(
      adapter.execute('read', { function: 3, address: 0, count: 1 }, { timeoutMs: 120, operation: 'read' }),
      (err: unknown) => err instanceof ExternalAdapterError && err.code === 'ADAPTER_TIMEOUT',
    );
  } finally {
    mock.server.close();
  }
});

test('modbus: 连接不通 → ADAPTER_UNREACHABLE', async () => {
  const port = await closedPort();
  const adapter = new ModbusTcpAdapter(
    conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port, allow_private_host: true } }),
  );
  await assert.rejects(
    adapter.execute('read', { function: 3, address: 0, count: 1 }, { timeoutMs: 800, operation: 'read' }),
    (err: unknown) => err instanceof ExternalAdapterError && err.code === 'ADAPTER_UNREACHABLE',
  );
});

test('modbus: 探活成功与失败都能区分', async () => {
  const mock = await startModbusMock();
  try {
    const adapter = new ModbusTcpAdapter(
      conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port: mock.port, allow_private_host: true } }),
    );
    const ok = await adapter.healthCheck(2000);
    assert.equal(ok.ok, true);
  } finally {
    mock.server.close();
  }
  const port = await closedPort();
  const down = new ModbusTcpAdapter(
    conn({ protocol: 'modbus-tcp', config: { host: '127.0.0.1', port, allow_private_host: true } }),
  );
  const failed = await down.healthCheck(800);
  assert.equal(failed.ok, false);
  assert.match(failed.detail, /unreachable|失败|超时/);
});
