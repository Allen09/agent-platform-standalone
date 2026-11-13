import { createConnection, type Socket } from 'net';
import {
  ExternalAdapterError,
  type ExternalAdapter,
  type ExternalCallOptions,
  type ExternalCallResult,
  type ExternalConnectionRecord,
  type ExternalHealthResult,
  type ExternalRequestPayload,
} from './contract';

/**
 * 工业侧常见协议的参考实现：Modbus TCP（最小子集）。
 *
 * 选型说明（why Modbus TCP）：
 *   - 不引入新的三方依赖，`node:net` 即可实现，openEuler 上无需额外系统库；
 *   - 现场 PLC/网关/仪表普遍支持，可作为「工业侧确定性系统」的接入基线；
 *   - OPC UA 需要证书管理、会话/订阅栈（通常依赖 node-opcua 等三方包），
 *     接入路径见 `docs` 与本文件末尾说明：把 OpcUaAdapter 实现同一 ExternalAdapter 契约，
 *     在 registry 里按 protocol 注册即可，工具出口的护栏完全复用。
 *
 * 覆盖：FC3 读保持寄存器、FC6 写单寄存器、FC16 写多寄存器；写后默认回读校验。
 * 分类：连接拒绝/不可达 → unreachable；超时 → timeout；MBAP/功能码/字节数不符 → protocol；
 *       异常码（0x80|FC）→ rejected。
 */

interface ModbusConfig {
  host?: string;
  port?: number;
  unit_id?: number;
  health_address?: number;
}

const MAX_REGISTERS = 125;
const EXCEPTION_TEXT: Record<number, string> = {
  1: '非法功能码',
  2: '非法数据地址',
  3: '非法数据值',
  4: '从站设备故障',
  5: '确认（处理中）',
  6: '从站设备忙',
};

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  );
}

function requireRegister(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) {
    throw new ExternalAdapterError('protocol', `Modbus 参数 ${field} 必须是 0..65535 的整数`, { field });
  }
  return n;
}

export class ModbusTcpAdapter implements ExternalAdapter {
  readonly protocol = 'modbus-tcp' as const;

  private readonly host: string;
  private readonly port: number;
  private readonly unitId: number;
  private readonly healthAddress: number;

  constructor(conn: ExternalConnectionRecord) {
    const config = (conn.config ?? {}) as ModbusConfig;
    if (typeof config.host !== 'string' || !config.host.trim()) {
      throw new ExternalAdapterError('config', `Modbus 连接 ${conn.key} 缺少 host`, { connection: conn.key });
    }
    this.host = config.host.trim();
    this.port = Number(config.port ?? 502);
    if (!Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new ExternalAdapterError('config', `Modbus 连接 ${conn.key} 的 port 非法`, { connection: conn.key });
    }
    this.unitId = Number(config.unit_id ?? 1);
    if (!Number.isInteger(this.unitId) || this.unitId < 0 || this.unitId > 255) {
      throw new ExternalAdapterError('config', `Modbus 连接 ${conn.key} 的 unit_id 非法`, { connection: conn.key });
    }
    this.healthAddress = Number(config.health_address ?? 0);
    if (isPrivateHost(this.host) && (conn.config as { allow_private_host?: boolean }).allow_private_host !== true) {
      throw new ExternalAdapterError(
        'config',
        `Modbus 连接 ${conn.key} 指向私网/回环地址，但未在连接参数中声明 allow_private_host`,
        { connection: conn.key, host: this.host },
      );
    }
  }

  /** 建立 TCP 连接；失败按网络层原因分类 */
  private connect(timeoutMs: number): Promise<Socket> {
    return new Promise<Socket>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(
          new ExternalAdapterError('timeout', `Modbus 连接超时（>${timeoutMs}ms）：${this.host}:${this.port}`, {
            host: this.host,
            port: this.port,
            timeout_ms: timeoutMs,
          }),
        );
      }, timeoutMs);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.setNoDelay(true);
        resolve(socket);
      });
      socket.once('error', (err: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const kind = err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'EHOSTUNREACH'
          ? 'unreachable'
          : 'protocol';
        reject(
          new ExternalAdapterError(kind, `Modbus 连接失败（${kind}）：${this.host}:${this.port}：${err.message}`, {
            host: this.host,
            port: this.port,
            code: err.code ?? null,
          }),
        );
      });
    });
  }

  /** 一次请求/响应（单连接、单事务），返回 PDU（不含 MBAP 与单元号） */
  private async exchange(pdu: Buffer, timeoutMs: number, transactionId: number): Promise<Buffer> {
    const socket = await this.connect(timeoutMs);
    const header = Buffer.alloc(7);
    header.writeUInt16BE(transactionId & 0xffff, 0);
    header.writeUInt16BE(0, 2); // protocol id 必须为 0
    header.writeUInt16BE(pdu.length + 1, 4); // unit id + pdu
    header.writeUInt8(this.unitId, 6);
    const frame = Buffer.concat([header, pdu]);

    return new Promise<Buffer>((resolve, reject) => {
      let buffered = Buffer.alloc(0);
      let settled = false;
      const finish = (err: ExternalAdapterError | null, result?: Buffer) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners('data');
        socket.destroy();
        if (err) reject(err);
        else resolve(result as Buffer);
      };
      const timer = setTimeout(() => {
        finish(new ExternalAdapterError('timeout', `Modbus 响应超时（>${timeoutMs}ms）`, { timeout_ms: timeoutMs }));
      }, timeoutMs);

      socket.on('data', (chunk: Buffer) => {
        buffered = Buffer.concat([buffered, chunk]);
        if (buffered.length < 6) return;
        const length = buffered.readUInt16BE(4);
        if (buffered.length < 6 + length) return;
        const tx = buffered.readUInt16BE(0);
        const protocolId = buffered.readUInt16BE(2);
        if (tx !== (transactionId & 0xffff)) {
          return finish(
            new ExternalAdapterError('protocol', `Modbus 事务号不匹配：期望 ${transactionId}，收到 ${tx}`, {
              expected: transactionId,
              actual: tx,
            }),
          );
        }
        if (protocolId !== 0) {
          return finish(new ExternalAdapterError('protocol', `Modbus 协议标识非法：${protocolId}`, { protocol_id: protocolId }));
        }
        if (length < 2) {
          return finish(new ExternalAdapterError('protocol', `Modbus 帧长度非法：${length}`, { length }));
        }
        const unit = buffered.readUInt8(6);
        if (unit !== this.unitId) {
          return finish(new ExternalAdapterError('protocol', `Modbus 单元号不匹配：期望 ${this.unitId}，收到 ${unit}`, {
            expected: this.unitId,
            actual: unit,
          }));
        }
        finish(null, buffered.subarray(7, 6 + length));
      });
      socket.once('error', (err: NodeJS.ErrnoException) => {
        const kind = err.code === 'ECONNRESET' || err.code === 'ECONNREFUSED' ? 'unreachable' : 'protocol';
        finish(new ExternalAdapterError(kind, `Modbus 通信中断（${kind}）：${err.message}`, { code: err.code ?? null }));
      });
      socket.once('close', () => {
        finish(new ExternalAdapterError('protocol', 'Modbus 连接在响应完成前被关闭'));
      });
      socket.write(frame);
    });
  }

  private checkException(pdu: Buffer, functionCode: number): void {
    if (pdu.length >= 2 && (pdu[0] & 0x80) !== 0) {
      const exceptionCode = pdu[1];
      throw new ExternalAdapterError(
        'rejected',
        `Modbus 从站拒绝：异常码 ${exceptionCode}（${EXCEPTION_TEXT[exceptionCode] ?? '未知异常'}）`,
        { exception_code: exceptionCode, function: pdu[0] & 0x7f },
      );
    }
    if (pdu.length < 1 || pdu[0] !== functionCode) {
      throw new ExternalAdapterError(
        'protocol',
        `Modbus 功能码回显不符：期望 ${functionCode}，收到 ${pdu.length ? pdu[0] : '(空)'}`,
        { expected: functionCode, actual: pdu.length ? pdu[0] : null },
      );
    }
  }

  private async readRegisters(address: number, count: number, timeoutMs: number): Promise<number[]> {
    if (count < 1 || count > MAX_REGISTERS) {
      throw new ExternalAdapterError('protocol', `Modbus 读取寄存器数量必须是 1..${MAX_REGISTERS}`, { count });
    }
    const pdu = Buffer.alloc(5);
    pdu.writeUInt8(3, 0);
    pdu.writeUInt16BE(address, 1);
    pdu.writeUInt16BE(count, 3);
    const response = await this.exchange(pdu, timeoutMs, nextTransactionId());
    this.checkException(response, 3);
    const byteCount = response.readUInt8(1);
    if (byteCount !== count * 2) {
      throw new ExternalAdapterError(
        'protocol',
        `Modbus 字节数不符：期望 ${count * 2}，收到 ${byteCount}`,
        { expected: count * 2, actual: byteCount },
      );
    }
    if (response.length < 2 + byteCount) {
      throw new ExternalAdapterError('protocol', 'Modbus 响应体长度不足', {
        expected: 2 + byteCount,
        actual: response.length,
      });
    }
    const registers: number[] = [];
    for (let i = 0; i < count; i += 1) {
      registers.push(response.readUInt16BE(2 + i * 2));
    }
    return registers;
  }

  async execute(
    operation: 'read' | 'write' | 'health',
    payload: ExternalRequestPayload,
    opts: ExternalCallOptions,
  ): Promise<ExternalCallResult> {
    const timeoutMs = Math.min(Math.max(opts.timeoutMs, 100), 60_000);
    const started = Date.now();
    if (operation === 'health') {
      const socket = await this.connect(timeoutMs);
      socket.destroy();
      return {
        status: 'ok',
        protocol: this.protocol,
        operation,
        elapsedMs: Date.now() - started,
        data: { healthy: true, unit_id: this.unitId },
      };
    }

    const functionCode = Number(payload.function ?? (operation === 'write' ? 6 : 3));
    if (functionCode === 3) {
      const address = requireRegister(payload.address, 'address');
      const count = Number(payload.count ?? 1);
      const registers = await this.readRegisters(address, count, timeoutMs);
      return {
        status: 'ok',
        protocol: this.protocol,
        operation,
        elapsedMs: Date.now() - started,
        data: { function: 3, address, count, registers },
      };
    }

    if (operation !== 'write') {
      throw new ExternalAdapterError('protocol', `读操作不支持功能码 ${functionCode}（仅 FC3）`, {
        function: functionCode,
      });
    }

    const address = requireRegister(payload.address, 'address');
    const values = Array.isArray(payload.values) ? payload.values.map((v) => requireRegister(v, 'values')) : [];
    if (functionCode === 6) {
      if (values.length !== 1) {
        throw new ExternalAdapterError('protocol', 'FC6 写单寄存器需要且仅需要一个 values 元素', {
          values: values.length,
        });
      }
      const pdu = Buffer.alloc(5);
      pdu.writeUInt8(6, 0);
      pdu.writeUInt16BE(address, 1);
      pdu.writeUInt16BE(values[0], 3);
      const response = await this.exchange(pdu, timeoutMs, nextTransactionId());
      this.checkException(response, 6);
      if (response.length < 5 || response.readUInt16BE(1) !== address || response.readUInt16BE(3) !== values[0]) {
        throw new ExternalAdapterError('protocol', 'FC6 响应回显与请求不一致', { address });
      }
    } else if (functionCode === 16) {
      if (values.length < 1 || values.length > MAX_REGISTERS) {
        throw new ExternalAdapterError('protocol', `FC16 写寄存器数量必须是 1..${MAX_REGISTERS}`, {
          values: values.length,
        });
      }
      const pdu = Buffer.alloc(6 + values.length * 2);
      pdu.writeUInt8(16, 0);
      pdu.writeUInt16BE(address, 1);
      pdu.writeUInt16BE(values.length, 3);
      pdu.writeUInt8(values.length * 2, 5);
      values.forEach((value, index) => pdu.writeUInt16BE(value, 6 + index * 2));
      const response = await this.exchange(pdu, timeoutMs, nextTransactionId());
      this.checkException(response, 16);
      if (response.length < 5 || response.readUInt16BE(1) !== address || response.readUInt16BE(3) !== values.length) {
        throw new ExternalAdapterError('protocol', 'FC16 响应回显与请求不一致', { address });
      }
    } else {
      throw new ExternalAdapterError('protocol', `写操作不支持功能码 ${functionCode}（仅 FC6/FC16）`, {
        function: functionCode,
      });
    }

    const verify = payload.verify !== false;
    let verified = false;
    let observed: number[] | null = null;
    if (verify) {
      observed = await this.readRegisters(address, values.length, timeoutMs);
      verified = observed.every((value, index) => value === values[index]);
      if (!verified) {
        throw new ExternalAdapterError('rejected', 'Modbus 写入后回读不一致', {
          address,
          expected: values,
          observed,
          reason: 'readback_mismatch',
        });
      }
    }

    return {
      status: 'ok',
      protocol: this.protocol,
      operation,
      elapsedMs: Date.now() - started,
      data: { function: functionCode, address, written: values, verified, observed },
    };
  }

  async healthCheck(timeoutMs: number): Promise<ExternalHealthResult> {
    const started = Date.now();
    try {
      const registers = await this.readRegisters(this.healthAddress, 1, timeoutMs);
      return {
        ok: true,
        protocol: this.protocol,
        latencyMs: Date.now() - started,
        detail: `Modbus 探活成功（FC3 @${this.healthAddress}=${registers[0]}）`,
      };
    } catch (err) {
      // 从站返回异常码说明设备在线但不接受该地址：连接层面仍算健康
      if (err instanceof ExternalAdapterError && err.failure === 'rejected') {
        return {
          ok: true,
          protocol: this.protocol,
          latencyMs: Date.now() - started,
          detail: `Modbus 从站在线，但探活地址被拒绝：${err.message}`,
        };
      }
      return {
        ok: false,
        protocol: this.protocol,
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async close(): Promise<void> {
    // 每次请求独立连接，无长连接需要关闭
  }
}

let transactionCounter = 0;
function nextTransactionId(): number {
  transactionCounter = (transactionCounter + 1) & 0xffff;
  return transactionCounter;
}

/**
 * OPC UA 接入路径（本机技术栈不引入证书/会话栈，故先提供 Modbus 实现）：
 *   1. 新增 `OpcUaAdapter implements ExternalAdapter`，用 node-opcua 建立安全通道
 *      （端点 URL、安全策略、用户证书均由连接登记引用，证书路径用 credential_ref=env:CERT_PATH 之类引用）；
 *   2. 在 registry 的协议分派里增加 `opcua`；
 *   3. 读/写分别映射到 Read / Write 服务，返回结构映射到 ExternalCallResult.data；
 *   4. 错误分类保持同一套：连接/通道故障 → unreachable，请求超时 → timeout，
 *      服务层 StatusCode 非 Good → rejected，解码失败 → protocol/schema。
 * 工具出口的策略、幂等、限幅、速率、熔断、回读、预演、审计无需改动。
 */
