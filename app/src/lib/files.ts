/**
 * 上传文件核心逻辑（工作流 / Agent 的多模态输入）。
 *
 * 约定：二进制只落磁盘（storage.ts），数据库 file_objects 只存元信息；
 * 工作流触发输入里传的是「文件引用对象」而不是内容本身。
 */
import { createHash, randomUUID } from 'node:crypto';
import { queryDb } from '@/lib/db';
import { defaultStorageKind, getStorage, StorageNotFoundError } from '@/lib/storage';
import {
  assertFileQuota,
  FileInputError,
  fileTtlDays,
  type FileObjectRow,
  type FilePayload,
  type FileRef,
} from './file-refs';

// 引用解析相关逻辑放在 file-refs.ts（不依赖文件系统），此处统一对外导出
export {
  assertFileQuota,
  FileInputError,
  FileQuotaError,
  fileQuotaLimits,
  fileTtlDays,
  formatMb,
  getFileRow,
  inspectFileQuota,
  isImageMime,
  maxFilesPerRun,
  resolveFileInput,
  resolveFileListInput,
  toFileRef,
} from './file-refs';
export type {
  FileByteLoader,
  FileObjectRow,
  FilePayload,
  FileQuotaLimits,
  FileQuotaUsage,
  FileRef,
} from './file-refs';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

const ALLOWED_MIME = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  DOCX_MIME,
  XLSX_MIME,
]);

const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  docx: DOCX_MIME,
  xlsx: XLSX_MIME,
};

/** 单文件大小上限（MB → byte），默认 20MB */
export function maxUploadBytes(): number {
  const mb = Number(process.env.MAX_UPLOAD_MB ?? '20');
  const safe = Number.isFinite(mb) && mb > 0 ? mb : 20;
  return Math.floor(safe * 1024 * 1024);
}

/** 文件保留天数由 file-refs.ts 的 fileTtlDays() 提供（清理任务共用同一配置） */

/** 文件名清洗：去掉路径、控制字符与非法字符，限制长度 */
export function sanitizeFilename(name: string): string {
  const base = (name || '').split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  const limited = Array.from(cleaned).slice(0, 120).join('');
  return limited || 'file';
}

function normalizeMime(mime: string | undefined): string | null {
  if (!mime) return null;
  const base = mime.split(';')[0].trim().toLowerCase();
  if (!base || base === 'application/octet-stream') return null;
  const aliases: Record<string, string> = {
    'image/jpg': 'image/jpeg',
    'image/pjpeg': 'image/jpeg',
    'text/x-markdown': 'text/markdown',
    'application/x-zip-compressed': 'application/zip',
  };
  return aliases[base] ?? base;
}

/** 从扩展名推断类型 */
export function guessMimeFromExt(filename: string): string | null {
  const dot = filename.lastIndexOf('.');
  if (dot < 0) return null;
  const ext = filename.slice(dot + 1).toLowerCase();
  return EXT_MIME[ext] ?? null;
}

/** 读取文件头判断真实容器类型；无法判断返回 null */
export function sniffMime(buffer: Buffer): string | null {
  if (buffer.length < 4) return null;
  const ascii = (start: number, end: number): string => buffer.subarray(start, end).toString('ascii');

  if (buffer.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 4) === 'GIF8') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 4) === '%PDF') return 'application/pdf';
  // docx / xlsx 都是 zip 容器，真实类型由调用方结合扩展名判定
  if (buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04) {
    return 'application/zip';
  }
  return null;
}

/** 粗略判断是否为文本内容（含 UTF-8 中文也可通过） */
export function isProbablyText(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 512);
  if (sample.length === 0) return true;
  let control = 0;
  for (const byte of sample) {
    if (byte === 0) return false;
    if (byte < 9 || (byte > 13 && byte < 32)) control += 1;
  }
  return control / sample.length < 0.05;
}

/** 结合魔数、声明类型与扩展名，得出最终可信的 MIME */
export function resolveUploadMime(buffer: Buffer, filename: string, declared?: string): string {
  const declaredNorm = normalizeMime(declared);
  const byExt = guessMimeFromExt(filename);
  const sniffed = sniffMime(buffer);

  if (sniffed === 'application/zip') {
    const container = declaredNorm ?? byExt;
    if (container === DOCX_MIME || container === XLSX_MIME) return container;
    throw new FileInputError('不支持的压缩/Office 类型（仅支持 .docx / .xlsx）');
  }
  if (sniffed) {
    if (!ALLOWED_MIME.has(sniffed)) {
      throw new FileInputError(`不支持的文件类型：${sniffed}`);
    }
    return sniffed;
  }
  const candidate = declaredNorm ?? byExt;
  if (candidate && ALLOWED_MIME.has(candidate) && isProbablyText(buffer)) {
    return candidate;
  }
  throw new FileInputError('无法识别的文件类型（支持图片 / PDF / 文本 / docx / xlsx）');
}

export interface PutFileOptions {
  buffer: Buffer;
  filename: string;
  declaredMime?: string;
  ownerType?: 'user' | 'agent' | 'workflow_run';
  ownerId?: string | null;
  createdBy?: string | null;
}

/** 落盘 + 落库，返回文件引用 */
export async function putFile(options: PutFileOptions): Promise<FileRef & { expires_at: string | null }> {
  const { buffer } = options;
  if (buffer.length === 0) throw new FileInputError('文件内容为空');
  const limit = maxUploadBytes();
  if (buffer.length > limit) {
    throw new FileInputError(`文件超过大小上限 ${limit / 1024 / 1024}MB`, 413);
  }

  // 配额（所有者维度 + 平台总量），超限抛 FileQuotaError(413)
  const ownerType = options.ownerType ?? 'user';
  await assertFileQuota(ownerType, options.ownerId ?? null, buffer.length);

  const filename = sanitizeFilename(options.filename);
  const mime = resolveUploadMime(buffer, filename, options.declaredMime);

  const now = new Date();
  const id = `file_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const key = [
    options.ownerType ?? 'user',
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
    id,
  ].join('/');
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const expiresAt = new Date(now.getTime() + fileTtlDays() * 24 * 60 * 60 * 1000);

  // 新上传写入目标由 FILE_STORAGE_KIND 决定（存量文件仍按各自 storage_kind 读取）
  const storageKind = defaultStorageKind();
  const storage = getStorage(storageKind);
  await storage.put(key, buffer);

  try {
    await queryDb(
      `INSERT INTO public.file_objects
         (id, owner_type, owner_id, filename, mime, size_bytes, sha256, storage_kind, storage_key, created_by, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        options.ownerType ?? 'user',
        options.ownerId ?? null,
        filename,
        mime,
        buffer.length,
        sha256,
        storageKind,
        key,
        options.createdBy ?? null,
        now,
        expiresAt,
      ],
    );
  } catch (err) {
    // 落库失败时清掉已写入的存储对象，避免产生孤儿文件
    await storage.delete(key).catch(() => undefined);
    throw err;
  }

  return {
    file_id: id,
    filename,
    mime,
    size_bytes: buffer.length,
    sha256,
    expires_at: expiresAt.toISOString(),
  };
}

export async function readFileBytes(row: FileObjectRow): Promise<Buffer> {
  try {
    return await getStorage(row.storage_kind).get(row.storage_key);
  } catch (err) {
    // 只有「对象不存在」才归为 410；存储服务故障按 500 抛出，避免误导为文件已丢失
    if (err instanceof StorageNotFoundError) {
      throw new FileInputError(`文件内容缺失：${row.id}`, 410);
    }
    throw err;
  }
}

/** 读取文件并附带多模态可直接使用的 data URL（供引擎注入使用） */
export async function loadFilePayload(row: FileObjectRow): Promise<FilePayload> {
  const bytes = await readFileBytes(row);
  return {
    bytes,
    dataUrl: `data:${row.mime};base64,${bytes.toString('base64')}`,
  };
}

/** 软删除（保留审计痕迹，磁盘文件同步清理） */
export async function deleteFile(id: string): Promise<void> {
  const res = await queryDb<{ storage_kind: string; storage_key: string }>(
    `UPDATE public.file_objects
        SET status = 'deleted'
      WHERE id = $1 AND status = 'ready'
      RETURNING storage_kind, storage_key`,
    [id],
  );
  const row = res.rows[0];
  if (row) {
    await getStorage(row.storage_kind).delete(row.storage_key).catch(() => undefined);
  }
}
