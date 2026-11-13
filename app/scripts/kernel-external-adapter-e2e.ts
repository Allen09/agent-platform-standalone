/**
 * 外部确定性系统适配器验收脚本（手工运行，不进入 pnpm test）
 *
 *   pnpm exec tsx scripts/kernel-external-adapter-e2e.ts
 *
 * 前置：pnpm db:init（含 033 迁移）
 *
 * 覆盖：
 *   1. 连接登记：凭据只存引用（env:），库里无明文；
 *   2. 统一工具出口：读、写、回读、幂等重放、缺少幂等键被拒；
 *   3. 五类失败各自可区分：连接不通 / 超时 / 协议错误 / 业务拒绝 / 返回结构不符；
 *   4. 探活：HTTP / 工业协议成功与失败；
 *   5. 租户隔离：跨租户引用同名连接视为不存在。
 *
 * 外部端点：本机 mock（HTTP + Modbus TCP），不依赖任何真实厂商系统。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from 'node:net';
import { once } from 'node:events';

function loadEnvFile(file: string): void {
  if (!existsSync(file)) return;
  for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (!/^['"]/.test(value)) value = value.replace(/\s+#.*$/, '');
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

loadEnvFile(resolve(process.cwd(), '.env'));
loadEnvFile(resolve(process.cwd(), '.env.local'));

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL 缺失，无法运行端到端脚本');
  process.exit(1);
}

process.env.EXT_DEMO_TOKEN = 'demo-token-from-env';

import { queryDb } from '../src/lib/db';
import { createToolsApi } from '../src/kernel/tools';
import { executeExternalReadback, executeToolAdapter } from '../src/kernel/adapters/tool-adapter';
import { checkExternalConnection } from '../src/kernel/adapters/external/registry';
import type { KernelContext, ScenarioManifest, ToolAdapterSpec } from '../src/kernel/contracts';

const TENANT = 't-default';
const SCENARIO = 'ext.demo';
const RUN_ID = Date.now().toString(36);

let failures = 0;
function check(name: string, ok: boolean, extra?: unknown): void {
  if (ok) console.log(`  PASS  ${name}`);
  else {
    failures += 1;
    console.error(`  FAIL  ${name}`, extra === undefined ? '' : JSON.stringify(extra));
  }
}
function evidence(label: string, value: unknown): void {
  console.log(`  EVID  ${label}: ${JSON.stringify(value)}`);
}

async function listen(server: Server | TcpServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return address.port;
}

async function closedPort(): Promise<number> {
  const server = createTcpServer();
  const port = await listen(server);
  server.close();
  await once(server, 'close');
  return port;
}

// ---------- 本机 HTTP mock（通用系统接口） ----------
async function startHttpMock(): Promise<{
  port: number;
  server: Server;
  writes: Array<{ id: string; value: number; auth: string }>;
  store: Map<string, number>;
}> {
  const store = new Map<string, number>();
  const writes: Array<{ id: string; value: number; auth: string }> = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/health') return json(200, { ok: true, service: 'mock' });
    if (url.pathname === '/slow') {
      setTimeout(() => json(200, { ok: true }), 1200);
      return;
    }
    if (url.pathname === '/reject') return json(403, { ok: false, error: 'policy_denied' });
    if (url.pathname === '/bad-schema') return json(200, { ok: 'yes', item: { id: 1 } });
    const match = /^\/items\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const id = decodeURIComponent(match[1]);
      if (req.method === 'POST') {
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          let value = 0;
          try {
            value = Number((JSON.parse(raw || '{}') as { value?: number }).value ?? 0);
          } catch {
            value = 0;
          }
          store.set(id, value);
          writes.push({ id, value, auth: String(req.headers.authorization ?? '') });
          json(200, { ok: true });
        });
        return;
      }
      return json(200, { ok: true, item: { id, value: store.get(id) ?? 0 } });
    }
    return json(404, { ok: false });
  });
  const port = await listen(server);
  return { port, server, writes, store };
}

// ---------- 本机 Modbus TCP mock（工业侧协议） ----------
async function startModbusMock(): Promise<{
  port: number;
  server: TcpServer;
  registers: Map<number, number>;
  setMode: (mode: 'normal' | 'malformed' | 'silent') => void;
}> {
  const registers = new Map<number, number>();
  let mode: 'normal' | 'malformed' | 'silent' = 'normal';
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
        if (mode === 'malformed') {
          send(Buffer.from([pdu[0], 0]), 1);
          continue;
        }
        if (pdu[0] === 3) {
          const address = pdu.readUInt16BE(1);
          const count = pdu.readUInt16BE(3);
          const response = Buffer.alloc(2 + count * 2);
          response.writeUInt8(3, 0);
          response.writeUInt8(count * 2, 1);
          for (let i = 0; i < count; i += 1) response.writeUInt16BE(registers.get(address + i) ?? 0, 2 + i * 2);
          send(response);
        } else if (pdu[0] === 6) {
          registers.set(pdu.readUInt16BE(1), pdu.readUInt16BE(3));
          send(Buffer.from([6, pdu[1], pdu[2], pdu[3], pdu[4]]));
        }
      }
    });
  });
  const port = await listen(server);
  return { port, server, registers, setMode: (m) => { mode = m; } };
}

async function upsertConnection(input: {
  key: string;
  protocol: 'http' | 'modbus-tcp';
  config: Record<string, unknown>;
  credentialRef: string | null;
}): Promise<void> {
  await queryDb(
    `INSERT INTO kernel_external_connections
       (id, tenant_id, key, protocol, config, credential_ref, description, enabled, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, TRUE, 'e2e')
     ON CONFLICT (tenant_id, key) DO UPDATE SET
       protocol = EXCLUDED.protocol,
       config = EXCLUDED.config,
       credential_ref = EXCLUDED.credential_ref,
       description = EXCLUDED.description,
       enabled = TRUE,
       updated_at = NOW()`,
    [
      `extconn_${input.key}`,
      TENANT,
      input.key,
      input.protocol,
      JSON.stringify(input.config),
      input.credentialRef,
      '外部适配器验收连接（mock）',
    ],
  );
}

const WRITE_POLICY = { key: 'widget.write.policy', version: 1, rules: [], default: 'allow' as const };

const tools: Array<Record<string, unknown>> = [
  {
    name: 'widget.get',
    description: '读取一个对象（HTTP 通用接口）',
    action: 'widget.read',
    mode: 'read',
    input_schema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      additionalProperties: false,
    },
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.http',
      operation: 'read',
      request: {
        method: 'GET',
        path: '/items/{id}',
        expect: { status: [200], json: true, fields: { ok: 'boolean', 'item.id': 'string', 'item.value': 'number' } },
      },
      output_map: { ok: 'body.ok', item_id: 'body.item.id', value: 'body.item.value' },
    },
  },
  {
    name: 'widget.update',
    description: '写入一个对象并回读（HTTP 通用接口）',
    action: 'widget.write',
    mode: 'write',
    side_effect: 'write',
    risk_level: 'high',
    policy: { key: WRITE_POLICY.key, version: 1 },
    idempotency_key_field: 'request_id',
    readback: true,
    timeout_ms: 3000,
    retry: { max_attempts: 2, base_delay_ms: 50, max_delay_ms: 200, retryable_errors: ['ADAPTER_TIMEOUT'] },
    circuit_breaker: { failure_threshold: 5, cooldown_seconds: 5 },
    rate_limit: { window_seconds: 60, max_calls: 100 },
    input_schema: {
      type: 'object',
      required: ['item_id', 'value'],
      properties: {
        request_id: { type: 'string' },
        item_id: { type: 'string' },
        value: { type: 'number' },
      },
      additionalProperties: false,
    },
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.http',
      operation: 'write',
      request: {
        method: 'POST',
        path: '/items/{item_id}',
        body: { value: ':value' },
        expect: { status: [200], json: true, fields: { ok: 'boolean' } },
      },
      readback_request: {
        method: 'GET',
        path: '/items/{item_id}',
        expect: { status: [200], json: true, fields: { ok: 'boolean', 'item.id': 'string' } },
        match: { 'body.item.id': 'item_id' },
      },
      output_map: { ok: 'body.ok' },
    },
  },
  {
    name: 'device.read',
    description: '读取保持寄存器（工业协议）',
    action: 'widget.read',
    mode: 'read',
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.modbus',
      operation: 'read',
      request: { function: 3, address: 10, count: 2 },
      output_map: { registers: 'registers' },
    },
  },
  {
    name: 'device.write',
    description: '写单个寄存器并回读（工业协议）',
    action: 'widget.write',
    mode: 'write',
    side_effect: 'write',
    risk_level: 'high',
    policy: { key: WRITE_POLICY.key, version: 1 },
    idempotency_key_field: 'request_id',
    readback: true,
    timeout_ms: 3000,
    input_schema: {
      type: 'object',
      required: ['request_id', 'value'],
      properties: { request_id: { type: 'string' }, value: { type: 'integer' } },
      additionalProperties: false,
    },
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.modbus',
      operation: 'write',
      request: { function: 6, address: 20, values: [':value'], verify: true },
      readback_request: { function: 3, address: 20, count: 1, match: { 'registers.0': 'value' } },
      output_map: { verified: 'verified', observed: 'observed' },
    },
  },
  {
    name: 'net.slow',
    description: '超时端点',
    action: 'widget.read',
    mode: 'read',
    timeout_ms: 5000,
    retry: { max_attempts: 2, base_delay_ms: 50, max_delay_ms: 100, retryable_errors: ['ADAPTER_TIMEOUT'] },
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.http',
      operation: 'read',
      request: { method: 'GET', path: '/slow' },
      timeout_ms: 120,
    },
  },
  {
    name: 'net.reject',
    description: '对端拒绝端点',
    action: 'widget.read',
    mode: 'read',
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.http',
      operation: 'read',
      request: { method: 'GET', path: '/reject' },
    },
  },
  {
    name: 'net.schema',
    description: '返回结构不符端点',
    action: 'widget.read',
    mode: 'read',
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.http',
      operation: 'read',
      request: {
        method: 'GET',
        path: '/bad-schema',
        expect: { status: [200], json: true, fields: { 'item.id': 'string' } },
      },
    },
  },
  {
    name: 'net.down',
    description: '连接不通端点',
    action: 'widget.read',
    mode: 'read',
    adapter: {
      kind: 'external',
      connection_ref: 'ext.demo.down',
      operation: 'read',
      request: { method: 'GET', path: '/' },
    },
  },
];

const manifest = {
  key: SCENARIO,
  permissions: {
    resource_types: ['demo_widget'],
    actions: [
      { name: 'widget.read', mode: 'read' },
      { name: 'widget.write', mode: 'write' },
    ],
  },
  policies: [WRITE_POLICY],
  tools,
} as unknown as ScenarioManifest;

async function main(): Promise<void> {
  const httpMock = await startHttpMock();
  const modbusMock = await startModbusMock();
  const downPort = await closedPort();

  try {
    await upsertConnection({
      key: 'ext.demo.http',
      protocol: 'http',
      config: {
        base_url: `http://127.0.0.1:${httpMock.port}`,
        health_path: '/health',
        allow_private_host: true,
        auth: { type: 'bearer' },
      },
      credentialRef: 'env:EXT_DEMO_TOKEN',
    });
    await upsertConnection({
      key: 'ext.demo.modbus',
      protocol: 'modbus-tcp',
      config: { host: '127.0.0.1', port: modbusMock.port, unit_id: 1, allow_private_host: true },
      credentialRef: null,
    });
    await upsertConnection({
      key: 'ext.demo.down',
      protocol: 'http',
      config: { base_url: `http://127.0.0.1:${downPort}`, allow_private_host: true },
      credentialRef: null,
    });

    // ---------- 连接登记：凭据仅引用 ----------
    const { rows } = await queryDb<{ key: string; config: string; credential_ref: string | null }>(
      `SELECT key, config::text AS config, credential_ref FROM kernel_external_connections
        WHERE tenant_id = $1 AND key IN ('ext.demo.http','ext.demo.modbus','ext.demo.down')
        ORDER BY key`,
      [TENANT],
    );
    evidence('连接登记', rows.map((row) => ({ key: row.key, credential_ref: row.credential_ref })));
    check('凭据只存 env: 引用', rows.every((row) => !row.credential_ref || row.credential_ref.startsWith('env:')));
    check(
      '连接参数无明文密钥',
      rows.every((row) => !/demo-token-from-env|"password"|"secret"|"token"\s*:\s*"[^e]/.test(row.config)),
    );

    // ---------- 统一工具出口 ----------
    const auditEvents: Array<{ action: string }> = [];
    const ctx = {
      actor: { id: 'u-ext-e2e', role: 'member', teamId: null },
      tenantId: TENANT,
      instanceId: 'kin_ext_e2e',
      scenarioKey: SCENARIO,
    } as unknown as KernelContext;

    const handlers: Record<string, (input: { ctx: KernelContext; tool: string; args: Record<string, unknown> }) => Promise<unknown>> = {};
    const readbacks: Record<string, (input: { ctx: KernelContext; tool: string; args: Record<string, unknown>; output: unknown }) => Promise<{ ok: boolean; observed?: unknown; detail?: string }>> = {};
    const ctxFor = (c: KernelContext) => ({
      scenarioKey: SCENARIO,
      tenantId: c.tenantId,
      instanceId: c.instanceId,
      actor: c.actor,
    });
    for (const tool of manifest.tools ?? []) {
      const adapter = tool.adapter as ToolAdapterSpec | undefined;
      if (!adapter) continue;
      handlers[tool.name] = async ({ ctx: callCtx, args }) =>
        executeToolAdapter(tool.name, adapter, args, ctxFor(callCtx));
      if (adapter.kind === 'external' && tool.readback === true) {
        readbacks[tool.name] = async ({ ctx: callCtx, args }) =>
          executeExternalReadback(tool.name, adapter, args, ctxFor(callCtx));
      }
    }

    const api = createToolsApi({
      scenarioKey: SCENARIO,
      manifest,
      handlers,
      readbacks,
      getCtx: () => ctx,
      audit: {
        append: async (event) => {
          auditEvents.push({ action: event.action });
          return { id: 'kae_ext_e2e', seq: 1, hash: 'h', legacyWritten: true };
        },
      },
    });

    const readResult = await api.call('widget.get', { id: 'w-1' });
    check('HTTP 读成功', readResult.ok === true, readResult);
    evidence('HTTP 读结果', readResult.ok ? readResult.output : readResult.error);
    check('返回结构校验通过（output_map 取值）', readResult.ok && (readResult.output as Record<string, unknown>).ok === true);

    const requestId = `req-${RUN_ID}`;
    const writeResult = await api.call('widget.update', { request_id: requestId, item_id: 'w-1', value: 42 });
    check('HTTP 写成功并回读', writeResult.ok === true, writeResult);
    evidence('HTTP 写结果', writeResult.ok ? writeResult.output : writeResult.error);
    check('mock 收到一次写入且值正确', httpMock.writes.length === 1 && httpMock.writes[0].value === 42);
    check('鉴权来自 env 引用（Bearer）', httpMock.writes[0]?.auth === 'Bearer demo-token-from-env');

    const replay = await api.call('widget.update', { request_id: requestId, item_id: 'w-1', value: 42 });
    evidence('幂等重放', replay.ok ? { replayed: replay.replayed, output: replay.output } : replay.error);
    check('同一幂等键重放不重复写', replay.ok === true && replay.replayed === true && httpMock.writes.length === 1);

    const noKey = await api.call('widget.update', { item_id: 'w-1', value: 42 });
    check('缺少幂等键被工具出口拒绝', !noKey.ok && noKey.error.code === 'TOOL_IDEMPOTENCY_KEY_MISSING', noKey);
    evidence('缺少幂等键', noKey.ok ? noKey.output : noKey.error);

    const deviceWrite = await api.call('device.write', { request_id: `dev-${RUN_ID}`, value: 777 });
    check('工业协议写成功并回读', deviceWrite.ok === true, deviceWrite);
    evidence('工业协议写结果', deviceWrite.ok ? deviceWrite.output : deviceWrite.error);
    check('寄存器已写入并回读一致', modbusMock.registers.get(20) === 777);

    const deviceRead = await api.call('device.read', {});
    check('工业协议读成功', deviceRead.ok === true, deviceRead);
    evidence('工业协议读结果', deviceRead.ok ? deviceRead.output : deviceRead.error);

    // ---------- 五类失败 ----------
    const unreachable = await api.call('net.down', {});
    evidence('连接不通', unreachable.ok ? unreachable.output : unreachable.error);
    check('连接不通 → ADAPTER_UNREACHABLE', !unreachable.ok && unreachable.error.code === 'ADAPTER_UNREACHABLE');

    const timeout = await api.call('net.slow', {});
    evidence('超时', timeout.ok ? timeout.output : timeout.error);
    check('超时 → ADAPTER_TIMEOUT', !timeout.ok && timeout.error.code === 'ADAPTER_TIMEOUT');
    check(
      '超时按重试边界重试一次',
      auditEvents.filter((event) => event.action === 'tool.retried').length >= 1,
    );

    const rejected = await api.call('net.reject', {});
    evidence('业务拒绝', rejected.ok ? rejected.output : rejected.error);
    check('业务拒绝 → ADAPTER_REJECTED', !rejected.ok && rejected.error.code === 'ADAPTER_REJECTED');

    const schema = await api.call('net.schema', {});
    evidence('返回结构不符', schema.ok ? schema.output : schema.error);
    check('返回结构不符 → ADAPTER_SCHEMA_MISMATCH', !schema.ok && schema.error.code === 'ADAPTER_SCHEMA_MISMATCH');

    modbusMock.setMode('malformed');
    const protocolError = await api.call('device.read', {});
    modbusMock.setMode('normal');
    evidence('协议错误', protocolError.ok ? protocolError.output : protocolError.error);
    check('协议错误 → ADAPTER_PROTOCOL_ERROR', !protocolError.ok && protocolError.error.code === 'ADAPTER_PROTOCOL_ERROR');

    // ---------- 探活 ----------
    const healthHttp = await checkExternalConnection(TENANT, 'ext.demo.http', 2000);
    evidence('HTTP 探活', healthHttp);
    check('HTTP 探活成功', healthHttp.ok === true);
    const healthModbus = await checkExternalConnection(TENANT, 'ext.demo.modbus', 2000);
    evidence('工业协议探活', healthModbus);
    check('工业协议探活成功', healthModbus.ok === true);
    const healthDown = await checkExternalConnection(TENANT, 'ext.demo.down', 800);
    evidence('断连探活', healthDown);
    check('断连探活失败且给出原因', healthDown.ok === false && healthDown.detail.length > 0);

    // ---------- 租户隔离 ----------
    try {
      await checkExternalConnection('t-acme', 'ext.demo.http', 800);
      check('跨租户引用被拒绝', false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      evidence('跨租户引用', message);
      check('跨租户引用视为不存在', /不存在/.test(message));
    }

    evidence('审计动作', Array.from(new Set(auditEvents.map((event) => event.action))));
  } finally {
    httpMock.server.close();
    modbusMock.server.close();
  }
}

main()
  .then(() => {
    console.log(failures === 0 ? '\n外部适配器验收：全部通过' : `\n外部适配器验收：${failures} 项失败`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err) => {
    console.error('验收脚本异常：', err);
    process.exit(1);
  });
