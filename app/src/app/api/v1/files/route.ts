import { getCurrentUser, roleAtLeast } from '@/lib/auth';
import { verifyApiKey } from '@/lib/agents';
import { AUDIT, recordAudit } from '@/lib/audit';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import {
  FileInputError,
  FileQuotaError,
  fileQuotaLimits,
  fileTtlDays,
  inspectFileQuota,
  maxUploadBytes,
  putFile,
} from '@/lib/files';
import { initFileMaintenance } from '@/lib/file-maintenance';
import { registerFileCapabilities } from '@/lib/file-runtime';

export const runtime = 'nodejs';

const FILE_STATUSES = new Set(['ready', 'expired', 'deleted']);

interface FileListRow {
  id: string;
  owner_type: string;
  owner_id: string | null;
  filename: string;
  mime: string;
  size_bytes: number | string;
  storage_kind: string;
  status: string;
  created_by: string | null;
  created_at: string;
  expires_at: string | null;
}

/**
 * GET /api/v1/files —— 文件列表（登录态；member 看自己，admin 可看全部）
 * 查询参数：page / page_size / status(ready|expired|deleted|all) / scope(mine|all) /
 *          owner_type(user|agent) / keyword（文件名模糊）
 */
export async function GET(request: Request) {
  registerFileCapabilities();
  const user = await getCurrentUser(request).catch(() => null);
  if (!user) return apiError('未登录或会话已过期', 401, 401);

  const url = new URL(request.url);
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get('page_size')) || 20));
  const isAdmin = user.role === 'admin';

  const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'mine';
  if (scope === 'all' && !isAdmin) return apiError('仅管理员可查看全部文件', 403, 403);

  const statusRaw = (url.searchParams.get('status') || 'ready').toLowerCase();
  const status = statusRaw === 'all' ? null : FILE_STATUSES.has(statusRaw) ? statusRaw : 'ready';
  const ownerType = url.searchParams.get('owner_type');
  const keyword = (url.searchParams.get('keyword') || '').trim();

  const conditions: string[] = [];
  const params: unknown[] = [];
  let idx = 1;
  if (status) {
    conditions.push(`status = $${idx++}`);
    params.push(status);
  }
  if (scope === 'mine') {
    conditions.push(`created_by = $${idx++}`);
    params.push(user.id);
  }
  if (ownerType === 'user' || ownerType === 'agent') {
    conditions.push(`owner_type = $${idx++}`);
    params.push(ownerType);
  }
  if (keyword) {
    conditions.push(`filename ILIKE $${idx++}`);
    params.push(`%${keyword}%`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const countRes = await queryDb<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM public.file_objects ${where}`,
      params,
    );

    const offset = (page - 1) * pageSize;
    const listParams = [...params, pageSize, offset];
    const listRes = await queryDb<FileListRow>(
      `SELECT id, owner_type, owner_id, filename, mime, size_bytes, storage_kind,
              status, created_by, created_at, expires_at
         FROM public.file_objects
         ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${idx} OFFSET $${idx + 1}`,
      listParams,
    );

    const ownerUsage = await inspectFileQuota('user', user.id);
    const totalRes = await queryDb<{ bytes: string | number; count: number | string }>(
      `SELECT COALESCE(SUM(size_bytes), 0) AS bytes, COUNT(*) AS count
         FROM public.file_objects
        WHERE status = 'ready'`,
    );

    return apiSuccess({
      list: listRes.rows.map((row) => ({ ...row, size_bytes: Number(row.size_bytes) })),
      total: countRes.rows[0]?.total ?? 0,
      page,
      page_size: pageSize,
      scope,
      quota: {
        limits: fileQuotaLimits(),
        usage: {
          ownerBytes: ownerUsage.ownerBytes,
          ownerCount: ownerUsage.ownerCount,
          totalBytes: Number(totalRes.rows[0]?.bytes ?? 0),
          totalCount: Number(totalRes.rows[0]?.count ?? 0),
        },
      },
      meta: {
        ttl_days: fileTtlDays(),
        max_upload_mb: Math.floor(maxUploadBytes() / 1024 / 1024),
      },
    });
  } catch (err) {
    console.error('[files GET] error:', err);
    return apiError('读取文件列表失败', 1, 500);
  }
}

interface FileOwner {
  ownerType: 'user' | 'agent';
  ownerId: string;
  createdBy: string;
  actor: { id: string; email?: string; role: string };
}

/**
 * POST /api/v1/files
 * multipart/form-data，字段 file；
 * 鉴权：登录态（member+）或对外 API Key（Authorization: Bearer sk-agent-xxx）。
 */
export async function POST(request: Request) {
  // 进程内首次有文件流量时拉起过期清理循环（instrumentation 链不能引用 node:fs）
  initFileMaintenance();

  const owner = await resolveOwner(request);
  if (!owner.ok) {
    return apiError(owner.message, 401, owner.status);
  }

  const form = await request.formData().catch(() => null);
  if (!form) {
    return apiError('请求需要 multipart/form-data 格式', 1, 400);
  }

  const file = form.get('file');
  if (!file || typeof file === 'string') {
    return apiError('缺少 file 字段', 1, 400);
  }

  try {
    const buffer = Buffer.from(await file.arrayBuffer());
    const ref = await putFile({
      buffer,
      filename: file.name,
      declaredMime: file.type || undefined,
      ownerType: owner.value.ownerType,
      ownerId: owner.value.ownerId,
      createdBy: owner.value.createdBy,
    });

    await recordAudit({
      action: AUDIT.FILE_UPLOAD,
      actor: owner.value.actor,
      request,
      resourceType: 'file',
      resourceId: ref.file_id,
      result: 'success',
      detail: {
        filename: ref.filename,
        mime: ref.mime,
        size_bytes: ref.size_bytes,
        owner_type: owner.value.ownerType,
      },
    });

    return apiSuccess(ref, '上传成功');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = err instanceof FileInputError ? err.status : 500;
    if (status >= 500) console.error('[files POST] error:', err);
    await recordAudit({
      // 配额超限单独记一类动作，便于审计页快速筛出容量问题
      action: err instanceof FileQuotaError ? AUDIT.FILE_QUOTA_EXCEEDED : AUDIT.FILE_UPLOAD,
      actor: owner.value.actor,
      request,
      resourceType: 'file',
      result: 'failure',
      errorMsg: message,
      detail: { owner_type: owner.value.ownerType, owner_id: owner.value.ownerId },
    });
    return apiError(status >= 500 ? '上传文件失败' : message, 1, status);
  }
}

async function resolveOwner(
  request: Request,
): Promise<{ ok: true; value: FileOwner } | { ok: false; message: string; status: number }> {
  const user = await getCurrentUser(request).catch(() => null);
  if (user) {
    if (!roleAtLeast(user.role, 'member')) {
      return { ok: false, message: '当前角色无权上传文件', status: 403 };
    }
    return {
      ok: true,
      value: {
        ownerType: 'user',
        ownerId: user.id,
        createdBy: user.id,
        actor: { id: user.id, email: user.email, role: user.role },
      },
    };
  }

  const verified = await verifyApiKey(request);
  if (!verified.ok || !verified.identity) {
    return { ok: false, message: verified.message || '未授权', status: 401 };
  }
  return {
    ok: true,
    value: {
      ownerType: 'agent',
      ownerId: verified.identity.agentId,
      createdBy: `key:${verified.identity.keyId}`,
      actor: { id: verified.identity.keyId, role: 'external' },
    },
  };
}
