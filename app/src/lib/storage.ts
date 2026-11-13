/**
 * 文件存储适配层。
 *
 * 两种实现共用同一接口：
 *  - local：本地磁盘（FILE_STORAGE_DIR），存量数据默认走这里
 *  - s3   ：S3 兼容对象存储（AWS S3 / MinIO / 阿里云 OSS 的 S3 兼容端点）
 *
 * 按 file_objects.storage_kind 分流，存量 local 文件不迁移，新上传按
 * FILE_STORAGE_KIND 决定写入目标；读取/删除一律按行内 kind 选择适配器。
 */
import { constants as fsConstants } from 'node:fs';
import { createHash, createHmac } from 'node:crypto';
import { access, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** 对象不存在（供上层区分「文件已丢失」与「存储服务故障」） */
export class StorageNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageNotFoundError';
  }
}

export interface StorageAdapter {
  /** 写入（key 为相对路径，不含前导分隔符） */
  put(key: string, data: Buffer): Promise<void>;
  /** 读取完整内容 */
  get(key: string): Promise<Buffer>;
  /** 删除（不存在视为成功） */
  delete(key: string): Promise<void>;
  /** 是否存在 */
  exists(key: string): Promise<boolean>;
}

export type StorageKind = 'local' | 's3';

/**
 * 默认存储类型（新上传写入目标）。
 * 取值优先级：FILE_STORAGE_KIND（local/s3） > 配置了 S3_BUCKET 则 s3 > local。
 */
export function defaultStorageKind(): StorageKind {
  const raw = (process.env.FILE_STORAGE_KIND ?? '').trim().toLowerCase();
  if (raw) {
    if (raw === 'local' || raw === 's3') return raw;
    throw new Error(`FILE_STORAGE_KIND 取值非法：${raw}（仅支持 local / s3）`);
  }
  return process.env.S3_BUCKET ? 's3' : 'local';
}

/**
 * 存储根目录（仅 local）。
 * 生产环境由 scripts/start-standalone.mjs 注入 FILE_STORAGE_DIR（项目根 var/files），
 * 避免默认落到 .next/standalone 里被下次构建覆盖。
 */
export function storageRoot(): string {
  const configured = process.env.FILE_STORAGE_DIR;
  if (configured) return path.resolve(configured);
  return path.resolve(process.cwd(), 'var', 'files');
}

class LocalStorageAdapter implements StorageAdapter {
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** 解析并校验 key，禁止路径穿越 */
  private resolveKey(key: string): string {
    const abs = path.resolve(this.root, key);
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw new Error(`非法的存储路径：${key}`);
    }
    return abs;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const abs = this.resolveKey(key);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, data);
  }

  async get(key: string): Promise<Buffer> {
    try {
      return await readFile(this.resolveKey(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new StorageNotFoundError(`文件内容不存在：${key}`);
      }
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.resolveKey(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.resolveKey(key), fsConstants.F_OK);
      return true;
    } catch {
      return false;
    }
  }
}

// ============================================================================
// S3 兼容对象存储（AWS Signature V4，仅用 node:crypto + fetch，不引入 SDK 依赖）
// 文件上限 20MB（MAX_UPLOAD_MB 可调），单次 PUT 足够，无需分片上传。
// ============================================================================

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  forcePathStyle: boolean;
}

/** 读取并校验 S3 配置；缺项时给出中文报错（首次上传/读取时才会触发） */
export function s3Config(): S3Config {
  const bucket = process.env.S3_BUCKET?.trim();
  const accessKeyId = (process.env.S3_ACCESS_KEY_ID ?? process.env.AWS_ACCESS_KEY_ID)?.trim();
  const secretAccessKey = (
    process.env.S3_SECRET_ACCESS_KEY ?? process.env.AWS_SECRET_ACCESS_KEY
  )?.trim();
  const region = process.env.S3_REGION?.trim() || 'us-east-1';
  const endpoint = process.env.S3_ENDPOINT?.trim() || '';

  if (!bucket) throw new Error('S3 存储缺少配置：S3_BUCKET');
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('S3 存储缺少配置：S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY');
  }

  // 自建 MinIO 一般使用 path-style；AWS S3 使用 virtual-host style
  const styleRaw = process.env.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyle = styleRaw
    ? styleRaw === '1' || styleRaw === 'true'
    : Boolean(endpoint);

  return {
    endpoint: endpoint || `https://s3.${region}.amazonaws.com`,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    sessionToken: process.env.S3_SESSION_TOKEN?.trim() || undefined,
    forcePathStyle,
  };
}

/** RFC3986 编码（SigV4 要求，encodeURIComponent 会漏掉 ! ' ( ) *） */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** 对象 key 按路径分段编码（保留 / 分隔） */
export function encodeS3Key(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');

function sha256Hex(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** 派生 SigV4 签名密钥 */
function signingKey(secret: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secret}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  return hmac(kService, 'aws4_request');
}

function amzDateString(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, ''); // 20261030T120000Z
}

class S3StorageAdapter implements StorageAdapter {
  private readonly cfg: S3Config;

  constructor(cfg: S3Config) {
    this.cfg = cfg;
  }

  /** 构造请求 URL、canonical URI 与实际 Host（virtual-host style 时桶名在域名里） */
  private buildTarget(key: string): { url: string; canonicalUri: string; host: string } {
    const base = new URL(this.cfg.endpoint);
    const basePath = base.pathname.replace(/\/+$/, '');
    const encodedKey = encodeS3Key(key);
    if (this.cfg.forcePathStyle) {
      const canonicalUri = `${basePath}/${encodeRfc3986(this.cfg.bucket)}/${encodedKey}`;
      return {
        url: `${base.protocol}//${base.host}${canonicalUri}`,
        canonicalUri,
        host: base.host,
      };
    }
    const canonicalUri = `${basePath}/${encodedKey}`;
    const host = `${this.cfg.bucket}.${base.host}`;
    return { url: `${base.protocol}//${host}${canonicalUri}`, canonicalUri, host };
  }

  private async send(method: string, key: string, body?: Buffer): Promise<Response> {
    const { url, canonicalUri, host } = this.buildTarget(key);
    const payloadHash = body ? createHash('sha256').update(body).digest('hex') : EMPTY_SHA256;
    const now = new Date();
    const amzDate = amzDateString(now);
    const dateStamp = amzDate.slice(0, 8);

    const signed: Record<string, string> = {
      host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    if (this.cfg.sessionToken) signed['x-amz-security-token'] = this.cfg.sessionToken;

    const names = Object.keys(signed).sort();
    const canonicalHeaders = names.map((n) => `${n}:${signed[n].trim()}\n`).join('');
    const signedHeaders = names.join(';');
    const canonicalRequest = [
      method,
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      scope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    const signature = createHmac('sha256', signingKey(this.cfg.secretAccessKey, dateStamp, this.cfg.region))
      .update(stringToSign)
      .digest('hex');

    const headers: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (this.cfg.sessionToken) headers['x-amz-security-token'] = this.cfg.sessionToken;
    if (body) headers['content-type'] = 'application/octet-stream';

    // Buffer 是 ArrayBuffer 视图的旧类型别名，转成 Uint8Array 满足 BodyInit 约束
    return fetch(url, {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
    });
  }

  private async ensureOk(res: Response, action: string, key: string): Promise<void> {
    if (res.ok) return;
    if (res.status === 404) throw new StorageNotFoundError(`S3 文件不存在：${key}`);
    const text = await res.text().catch(() => '');
    throw new Error(
      `S3 ${action} 失败（HTTP ${res.status}）：${text.slice(0, 200) || '无响应内容'}`,
    );
  }

  async put(key: string, data: Buffer): Promise<void> {
    const res = await this.send('PUT', key, data);
    await this.ensureOk(res, '写入', key);
  }

  async get(key: string): Promise<Buffer> {
    const res = await this.send('GET', key);
    await this.ensureOk(res, '读取', key);
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(key: string): Promise<void> {
    const res = await this.send('DELETE', key);
    if (res.status === 404) return;
    await this.ensureOk(res, '删除', key);
  }

  async exists(key: string): Promise<boolean> {
    const res = await this.send('HEAD', key);
    if (res.ok) return true;
    if (res.status === 404) return false;
    throw new Error(`S3 探测失败（HTTP ${res.status}）：${key}`);
  }
}

function createStorage(kind: string): StorageAdapter {
  if (kind === 'local') return new LocalStorageAdapter(storageRoot());
  if (kind === 's3') return new S3StorageAdapter(s3Config());
  throw new Error(`未知的存储类型：${kind}（仅支持 local / s3）`);
}

const adapters = new Map<string, StorageAdapter>();

/** 按 kind 取适配器（默认取新上传目标）；同 kind 复用实例 */
export function getStorage(kind: string = defaultStorageKind()): StorageAdapter {
  let instance = adapters.get(kind);
  if (!instance) {
    instance = createStorage(kind);
    adapters.set(kind, instance);
  }
  return instance;
}
