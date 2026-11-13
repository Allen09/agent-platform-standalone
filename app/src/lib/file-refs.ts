/**
 * 文件引用的纯 DB 逻辑（不依赖文件系统）。
 *
 * 独立成模块的原因：workflow 引擎会被 instrumentation / 调度器链路编译，
 * 该链路不允许出现 node:fs / node:path 等内置模块；上传落盘相关实现留在 files.ts。
 */
import { queryDb } from '@/lib/db';

/** 可被界面提示的错误（携带 HTTP 状态码） */
export class FileInputError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = 'FileInputError';
    this.status = status;
  }
}

/** 一次运行允许的文件数量上限，默认 5 */
export function maxFilesPerRun(): number {
  const n = Number(process.env.MAX_FILES_PER_RUN ?? '5');
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5;
}

/** 文件保留天数，默认 7 天（上传时写入 expires_at，清理任务据此回收） */
export function fileTtlDays(): number {
  const n = Number(process.env.FILE_TTL_DAYS ?? '7');
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 7;
}

/** 超出配额（仍是可展示给用户的错误，HTTP 413） */
export class FileQuotaError extends FileInputError {
  constructor(message: string) {
    super(message, 413);
    this.name = 'FileQuotaError';
  }
}

export interface FileQuotaLimits {
  /** 单个所有者（用户/Agent）已用空间上限（byte），0 表示不限 */
  ownerBytes: number;
  /** 单个所有者可用文件数上限，0 表示不限 */
  ownerCount: number;
  /** 全平台已用空间上限（byte），0 表示不限 */
  totalBytes: number;
}

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name] ?? String(fallback));
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function envMb(name: string, fallbackMb: number): number {
  const mb = envInt(name, fallbackMb);
  return mb === 0 ? 0 : mb * 1024 * 1024;
}

/** 配额上限（环境变量，0 表示不限） */
export function fileQuotaLimits(): FileQuotaLimits {
  return {
    ownerBytes: envMb('FILE_QUOTA_MB_PER_OWNER', 1024),
    ownerCount: envInt('FILE_QUOTA_COUNT_PER_OWNER', 500),
    totalBytes: envMb('FILE_QUOTA_TOTAL_MB', 10240),
  };
}

export interface FileQuotaUsage {
  /** 该所有者 ready 状态文件总字节数 */
  ownerBytes: number;
  /** 该所有者 ready 状态文件数 */
  ownerCount: number;
  /** 全平台 ready 状态文件总字节数 */
  totalBytes: number;
}

export function formatMb(bytes: number): string {
  const mb = bytes / 1024 / 1024;
  return `${mb >= 100 ? Math.round(mb) : Number(mb.toFixed(1))}MB`;
}

/** 查询当前用量（含全平台总量） */
export async function inspectFileQuota(
  ownerType: string,
  ownerId: string | null,
): Promise<FileQuotaUsage> {
  const ownerRes = await queryDb<{ bytes: string | number; count: number | string }>(
    `SELECT COALESCE(SUM(size_bytes), 0) AS bytes, COUNT(*) AS count
       FROM public.file_objects
      WHERE status = 'ready' AND owner_type = $1 AND owner_id = $2`,
    [ownerType, ownerId],
  );
  const totalRes = await queryDb<{ bytes: string | number }>(
    `SELECT COALESCE(SUM(size_bytes), 0) AS bytes
       FROM public.file_objects
      WHERE status = 'ready'`,
  );
  return {
    ownerBytes: Number(ownerRes.rows[0]?.bytes ?? 0),
    ownerCount: Number(ownerRes.rows[0]?.count ?? 0),
    totalBytes: Number(totalRes.rows[0]?.bytes ?? 0),
  };
}

/**
 * 上传前校验配额，超限抛 FileQuotaError。
 * 说明：先查后插存在轻微竞态（并发上传可能短暂超限），此处按单进程部署形态不做额外加锁。
 */
export async function assertFileQuota(
  ownerType: string,
  ownerId: string | null,
  incomingBytes: number,
): Promise<void> {
  const limits = fileQuotaLimits();
  if (limits.ownerBytes === 0 && limits.ownerCount === 0 && limits.totalBytes === 0) return;

  const usage = await inspectFileQuota(ownerType, ownerId);

  if (limits.ownerCount > 0 && usage.ownerCount + 1 > limits.ownerCount) {
    throw new FileQuotaError(
      `文件数量已达上限 ${limits.ownerCount} 个，请先删除历史文件或调高 FILE_QUOTA_COUNT_PER_OWNER`,
    );
  }
  if (limits.ownerBytes > 0 && usage.ownerBytes + incomingBytes > limits.ownerBytes) {
    throw new FileQuotaError(
      `已超出文件存储配额：已用 ${formatMb(usage.ownerBytes)} / 上限 ${formatMb(limits.ownerBytes)}`,
    );
  }
  if (limits.totalBytes > 0 && usage.totalBytes + incomingBytes > limits.totalBytes) {
    throw new FileQuotaError(
      `平台文件存储总量已达上限 ${formatMb(limits.totalBytes)}，请联系管理员清理过期文件`,
    );
  }
}

export interface FileRef {
  file_id: string;
  filename: string;
  mime: string;
  size_bytes: number;
  sha256: string;
}

export interface FileObjectRow {
  id: string;
  owner_type: string;
  owner_id: string | null;
  filename: string;
  mime: string;
  size_bytes: number | string;
  sha256: string;
  storage_kind: string;
  storage_key: string;
  status: string;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
}

export function toFileRef(row: FileObjectRow): FileRef {
  return {
    file_id: row.id,
    filename: row.filename,
    mime: row.mime,
    size_bytes: Number(row.size_bytes),
    sha256: row.sha256,
  };
}

/**
 * 文件二进制内容（含可直接用于多模态消息的 data URL）。
 * 只有 node 运行时能构造，由调用方注入给引擎（引擎自身不依赖文件系统）。
 */
export interface FilePayload {
  bytes: Uint8Array;
  /** data:<mime>;base64,... */
  dataUrl: string;
}

/** 读取文件内容的能力注入点（避免引擎静态依赖 files.ts / storage.ts） */
export type FileByteLoader = (row: FileObjectRow) => Promise<FilePayload>;

/** 文件解析结果（纯文本抽取） */
export interface ParsedFile {
  text: string;
  filename: string;
  mime: string;
  /** pdf / docx / text */
  kind: string;
  /** PDF 页数 */
  pages?: number;
  /** 是否因长度上限被截断 */
  truncated: boolean;
  chars: number;
}

/** 文件解析能力注入点（避免引擎静态依赖 pdf-parse / mammoth 等 node 模块） */
export type FileParser = (
  row: FileObjectRow,
  options?: { maxChars?: number },
) => Promise<ParsedFile>;

/** 解析结果最大字符数，默认 20 万（避免超长 PDF 撑爆上下文） */
export function parseMaxChars(): number {
  const n = Number(process.env.FILE_PARSE_MAX_CHARS ?? '200000');
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 200000;
}

/** 批量解析时单个文件的结果（结构对齐 ParsedFile） */
export interface ParsedFilePart {
  filename: string;
  text: string;
  mime: string;
  kind: string;
  pages?: number;
  truncated: boolean;
  chars: number;
}

export interface CombinedParse {
  /** 合并后的文本：多文件按「【文件名】\n内容」拼接，空行分隔 */
  text: string;
  /** 任一文件被截断，或合并后超过总上限 */
  truncated: boolean;
  /** 每个文件的元信息（不含正文本体） */
  files: Array<Omit<ParsedFilePart, 'text'>>;
}

/**
 * 合并多个文件的解析结果，总长度受 maxChars 约束。
 * 单文件时原样返回其文本；多文件时加文件名标题，便于下游 LLM 区分来源。
 */
export function combineParsedFiles(parts: ParsedFilePart[], maxChars: number): CombinedParse {
  const multi = parts.length > 1;
  const blocks = parts.map((p) => (multi ? `【${p.filename}】\n${p.text}` : p.text));
  let text = blocks.join('\n\n');
  let truncated = parts.some((p) => p.truncated);
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : parseMaxChars();
  if (text.length > limit) {
    text = text.slice(0, limit);
    truncated = true;
  }
  return {
    text,
    truncated,
    files: parts.map((p) => ({
      filename: p.filename,
      mime: p.mime,
      kind: p.kind,
      pages: p.pages,
      truncated: p.truncated,
      chars: p.chars,
    })),
  };
}

export function isImageMime(mime: string): boolean {
  return /^image\/(png|jpeg|gif|webp)$/.test(mime);
}

export async function getFileRow(id: string): Promise<FileObjectRow | null> {
  const res = await queryDb<FileObjectRow>(
    `SELECT id, owner_type, owner_id, filename, mime, size_bytes, sha256,
            storage_kind, storage_key, status, created_by, created_at, expires_at
       FROM public.file_objects
      WHERE id = $1 AND status = 'ready'
      LIMIT 1`,
    [id],
  );
  return res.rows[0] ?? null;
}

/** 从外部传入值里取出 file_id */
function extractFileId(value: unknown): string | null {
  if (typeof value === 'string') {
    const id = value.trim();
    return id || null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const raw = rec.file_id ?? rec.fileId ?? rec.id;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  }
  return null;
}

/** 把触发输入里的文件值解析成规范引用（校验存在性/过期） */
export async function resolveFileInput(value: unknown): Promise<FileRef> {
  const id = extractFileId(value);
  if (!id) throw new FileInputError('文件输入格式错误：需要 file_id 或 { file_id } 对象');

  const row = await getFileRow(id);
  if (!row) throw new FileInputError(`文件不存在或已删除：${id}`);
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    throw new FileInputError(`文件已过期：${id}`);
  }
  return toFileRef(row);
}

/** 解析文件列表输入（数组 / 逗号分隔字符串 / 单对象） */
export async function resolveFileListInput(value: unknown, max = maxFilesPerRun()): Promise<FileRef[]> {
  let items: unknown[];
  if (Array.isArray(value)) {
    items = value;
  } else if (typeof value === 'string' && value.includes(',')) {
    items = value.split(',').map((s) => s.trim()).filter(Boolean);
  } else {
    items = [value];
  }

  if (items.length > max) {
    throw new FileInputError(`文件数量超过上限 ${max}`);
  }
  const refs: FileRef[] = [];
  for (const item of items) {
    refs.push(await resolveFileInput(item));
  }
  return refs;
}
