/**
 * 文件生命周期维护（node-only，不能从引擎链路引用）。
 *
 * 两件事：
 *  1. 过期清理：file_objects 中 status='ready' 且已到期（expires_at，缺省按
 *     created_at + FILE_TTL_DAYS）的记录 → 标记 status='expired' 并按行内 storage_kind
 *     删除对应存储对象（本地磁盘 / S3）
 *  2. 孤儿回收：本地磁盘上存在、但 file_objects 里已无对应 storage_key 的文件 → 删除
 *     （带最小存活时间保护，避免误删刚写入还没落库的文件；S3 侧不做枚举扫描）
 *
 * 触发方式：首次有文件流量时懒启动的进程内定时（默认 6 小时）、或管理员接口手动执行。
 */
import { readdir, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { queryDb } from '@/lib/db';
import { defaultStorageKind, getStorage, storageRoot } from '@/lib/storage';
import { AUDIT, recordAudit, type AuditActor } from '@/lib/audit';
import { registerFileCapabilities } from '@/lib/file-runtime';
import { fileTtlDays } from './file-refs';

/** 定时清理间隔（6 小时） */
export const FILE_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

const MAX_ERRORS = 5;

export interface PurgeResult {
  /** 扫描到的候选数 */
  scanned: number;
  /** 已清理（dryRun 时为「将清理」）数量 */
  purged: number;
  failed: number;
  bytesFreed: number;
  errors: string[];
}

export interface OrphanResult {
  /** 磁盘上扫描到的文件数 */
  scanned: number;
  removed: number;
  failed: number;
  bytesFreed: number;
  errors: string[];
}

export interface FileMaintenanceResult {
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  ttlDays: number;
  expired: PurgeResult;
  orphans: OrphanResult;
}

function pushError(errors: string[], message: string): void {
  if (errors.length < MAX_ERRORS) errors.push(message);
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/** 清理到期文件 */
export async function purgeExpiredFiles(
  options: { limit?: number; dryRun?: boolean; ttlDays?: number } = {},
): Promise<PurgeResult> {
  const limit = clampLimit(options.limit, 500, 5000);
  const ttlDays = options.ttlDays && options.ttlDays > 0 ? options.ttlDays : fileTtlDays();
  const dryRun = Boolean(options.dryRun);

  const res = await queryDb<{
    id: string;
    storage_kind: string;
    storage_key: string;
    size_bytes: string | number;
  }>(
    `SELECT id, storage_kind, storage_key, size_bytes
       FROM public.file_objects
      WHERE status = 'ready'
        AND COALESCE(expires_at, created_at + ($1::int * INTERVAL '1 day')) <= NOW()
      ORDER BY COALESCE(expires_at, created_at) ASC
      LIMIT $2`,
    [ttlDays, limit],
  );

  const result: PurgeResult = { scanned: 0, purged: 0, failed: 0, bytesFreed: 0, errors: [] };

  for (const row of res.rows) {
    result.scanned += 1;
    try {
      if (!dryRun) {
        // 先删对象存储再改状态：删失败时记录仍是 ready，下轮可重试
        await getStorage(row.storage_kind).delete(row.storage_key);
        const upd = await queryDb(
          `UPDATE public.file_objects
              SET status = 'expired'
            WHERE id = $1 AND status = 'ready'
            RETURNING id`,
          [row.id],
        );
        if (upd.rowCount === 0) continue; // 已被其它进程/手动删除处理
      }
      result.purged += 1;
      result.bytesFreed += Number(row.size_bytes);
    } catch (err) {
      result.failed += 1;
      pushError(result.errors, `${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return result;
}

interface DiskFile {
  key: string;
  size: number;
  mtimeMs: number;
}

/** 递归列出存储根目录下的所有文件（用于孤儿回收与统计） */
async function listDiskFiles(root: string, maxScan: number, maxAgeMs?: number): Promise<DiskFile[]> {
  const out: DiskFile[] = [];
  const stack: string[] = [root];

  while (stack.length > 0 && out.length < maxScan) {
    const dir = stack.pop() as string;
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // 目录不存在或无权限：跳过
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      if (out.length >= maxScan) break;
      const st = await stat(abs).catch(() => null);
      if (!st) continue;
      if (maxAgeMs !== undefined && Date.now() - st.mtimeMs < maxAgeMs) continue;
      out.push({
        key: path.relative(root, abs).split(path.sep).join('/'),
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    }
  }

  return out;
}

/** 回收孤儿磁盘文件（DB 已无记录） */
export async function purgeOrphanFiles(
  options: { minAgeHours?: number; dryRun?: boolean; maxScan?: number } = {},
): Promise<OrphanResult> {
  const dryRun = Boolean(options.dryRun);
  const maxScan = clampLimit(options.maxScan, 10000, 100000);
  const minAgeHours = clampLimit(options.minAgeHours, 24, 24 * 365);
  const minAgeMs = minAgeHours * 60 * 60 * 1000;

  const result: OrphanResult = { scanned: 0, removed: 0, failed: 0, bytesFreed: 0, errors: [] };
  const root = storageRoot();
  const diskFiles = await listDiskFiles(root, maxScan, minAgeMs);
  result.scanned = diskFiles.length;
  if (diskFiles.length === 0) return result;

  const known = await queryDb<{ storage_key: string }>(
    `SELECT storage_key FROM public.file_objects`,
  );
  const knownKeys = new Set(known.rows.map((r) => r.storage_key));
  // 孤儿扫描只针对本地磁盘，必须固定使用 local 适配器（默认 kind 可能是 s3）
  const storage = getStorage('local');

  for (const file of diskFiles) {
    if (knownKeys.has(file.key)) continue;
    try {
      if (!dryRun) await storage.delete(file.key);
      result.removed += 1;
      result.bytesFreed += file.size;
    } catch (err) {
      result.failed += 1;
      pushError(result.errors, `${file.key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return result;
}

/**
 * 执行一轮维护（过期清理 + 孤儿回收），并按结果落审计。
 * 定时任务在无事发生时跳过审计，避免产生噪音。
 */
export async function runFileMaintenance(
  options: {
    dryRun?: boolean;
    limit?: number;
    includeOrphans?: boolean;
    orphanMinAgeHours?: number;
    actor?: AuditActor | null;
    source?: 'schedule' | 'api';
  } = {},
): Promise<FileMaintenanceResult> {
  const dryRun = Boolean(options.dryRun);
  const includeOrphans = options.includeOrphans !== false;
  const startedAt = new Date();

  const expired = await purgeExpiredFiles({ limit: options.limit, dryRun });
  const orphans = includeOrphans
    ? await purgeOrphanFiles({ minAgeHours: options.orphanMinAgeHours, dryRun })
    : { scanned: 0, removed: 0, failed: 0, bytesFreed: 0, errors: [] };

  const finishedAt = new Date();
  const result: FileMaintenanceResult = {
    dryRun,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    ttlDays: fileTtlDays(),
    expired,
    orphans,
  };

  const touched =
    expired.purged > 0 || expired.failed > 0 || orphans.removed > 0 || orphans.failed > 0;
  if (dryRun || touched) {
    await recordAudit({
      action: AUDIT.FILE_PURGE,
      actor: options.actor ?? null,
      resourceType: 'file_lifecycle',
      result: expired.failed > 0 || orphans.failed > 0 ? 'failure' : 'success',
      detail: {
        source: options.source ?? 'schedule',
        dry_run: dryRun,
        ttl_days: result.ttlDays,
        expired,
        orphans,
      },
    }).catch(() => undefined);
  }

  return result;
}

export interface FileStorageStats {
  groups: Array<{ status: string; count: number; bytes: number }>;
  /** ready 状态文件按存储类型统计 */
  byKind: Array<{ kind: string; count: number; bytes: number }>;
  /** 新上传写入目标（local / s3） */
  defaultKind: string;
  readyCount: number;
  readyBytes: number;
  expiredCount: number;
  expiredBytes: number;
  orphanCount: number;
  orphanBytes: number;
}

/** 存储概览（管理接口用；孤儿统计会扫描磁盘） */
export async function getFileStorageStats(
  options: { scanOrphans?: boolean; orphanMinAgeHours?: number } = {},
): Promise<FileStorageStats> {
  const res = await queryDb<{ status: string; count: number | string; bytes: string | number }>(
    `SELECT status, COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes
       FROM public.file_objects
      GROUP BY status`,
  );

  const groups = res.rows.map((r) => ({
    status: r.status,
    count: Number(r.count),
    bytes: Number(r.bytes),
  }));

  const kindRes = await queryDb<{ kind: string; count: number | string; bytes: string | number }>(
    `SELECT storage_kind AS kind, COUNT(*) AS count, COALESCE(SUM(size_bytes), 0) AS bytes
       FROM public.file_objects
      WHERE status = 'ready'
      GROUP BY storage_kind`,
  );
  const byKind = kindRes.rows.map((r) => ({
    kind: r.kind,
    count: Number(r.count),
    bytes: Number(r.bytes),
  }));

  const ready = groups.find((g) => g.status === 'ready');
  const expired = groups.find((g) => g.status === 'expired');

  let orphanCount = 0;
  let orphanBytes = 0;
  if (options.scanOrphans) {
    const minAgeHours = clampLimit(options.orphanMinAgeHours, 24, 24 * 365);
    const diskFiles = await listDiskFiles(storageRoot(), 100000, minAgeHours * 60 * 60 * 1000);
    const known = await queryDb<{ storage_key: string }>(
      `SELECT storage_key FROM public.file_objects`,
    );
    const knownKeys = new Set(known.rows.map((r) => r.storage_key));
    for (const f of diskFiles) {
      if (knownKeys.has(f.key)) continue;
      orphanCount += 1;
      orphanBytes += f.size;
    }
  }

  return {
    groups,
    byKind,
    defaultKind: defaultStorageKind(),
    readyCount: ready?.count ?? 0,
    readyBytes: ready?.bytes ?? 0,
    expiredCount: expired?.count ?? 0,
    expiredBytes: expired?.bytes ?? 0,
    orphanCount,
    orphanBytes,
  };
}

/** 启动进程内维护循环（globalThis 单例，重复调用无副作用） */
export function initFileMaintenance(): void {
  // 首次有文件流量时顺带把文件能力注册到进程内注册表，供定时/自动触发的工作流使用
  registerFileCapabilities();
  if (process.env.FILE_PURGE_DISABLED === '1') return;
  const g = globalThis as { __fileMaintenanceStarted?: boolean };
  if (g.__fileMaintenanceStarted) return;
  g.__fileMaintenanceStarted = true;

  const run = () => {
    runFileMaintenance({ source: 'schedule' }).catch((err) => {
      console.error('[file-maintenance] run failed:', err);
    });
  };

  // 启动后延迟 30s，避开冷启动时的资源竞争
  setTimeout(run, 30_000);
  const timer = setInterval(run, FILE_PURGE_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`[file-maintenance] started (interval=${FILE_PURGE_INTERVAL_MS / 3600000}h)`);
}
