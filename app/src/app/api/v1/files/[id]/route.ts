import { getCurrentUser } from '@/lib/auth';
import { verifyApiKey } from '@/lib/agents';
import { AUDIT, recordAudit } from '@/lib/audit';
import { apiError, apiSuccess } from '@/lib/db';
import { deleteFile, FileInputError, getFileRow, readFileBytes, type FileObjectRow } from '@/lib/files';

export const runtime = 'nodejs';

interface Actor {
  userId: string | null;
  agentId: string | null;
  role: string | null;
  auditActor: { id: string; email?: string; role: string };
}

async function resolveActor(request: Request): Promise<Actor | null> {
  const user = await getCurrentUser(request).catch(() => null);
  if (user) {
    return {
      userId: user.id,
      agentId: null,
      role: user.role,
      auditActor: { id: user.id, email: user.email, role: user.role },
    };
  }
  const verified = await verifyApiKey(request);
  if (!verified.ok || !verified.identity) return null;
  return {
    userId: null,
    agentId: verified.identity.agentId,
    role: null,
    auditActor: { id: verified.identity.keyId, role: 'external' },
  };
}

function canAccess(row: FileObjectRow, actor: Actor): boolean {
  if (actor.role === 'admin') return true;
  if (actor.userId && row.created_by === actor.userId) return true;
  if (actor.agentId && row.owner_type === 'agent' && row.owner_id === actor.agentId) return true;
  return false;
}

/** GET /api/v1/files/:id —— 下载/预览（?download=1 强制附件） */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const actor = await resolveActor(request);
  if (!actor) return apiError('未授权', 401, 401);

  const row = await getFileRow(id);
  if (!row) return apiError('文件不存在或已删除', 404, 404);
  if (!canAccess(row, actor)) return apiError('无权访问该文件', 403, 403);

  try {
    const bytes = await readFileBytes(row);
    const url = new URL(request.url);
    const disposition = url.searchParams.get('download') === '1' ? 'attachment' : 'inline';
    await recordAudit({
      action: AUDIT.FILE_DOWNLOAD,
      actor: actor.auditActor,
      request,
      resourceType: 'file',
      resourceId: id,
      result: 'success',
      detail: { filename: row.filename },
    });

    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': row.mime,
        'Content-Length': String(bytes.length),
        'Content-Disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(row.filename)}`,
        'Cache-Control': 'private, max-age=60',
      },
    });
  } catch (err) {
    const status = err instanceof FileInputError ? err.status : 500;
    if (status >= 500) console.error('[files/:id GET] error:', err);
    return apiError(err instanceof Error ? err.message : '读取文件失败', 1, status);
  }
}

/** DELETE /api/v1/files/:id —— 软删除并清理磁盘 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const actor = await resolveActor(request);
  if (!actor) return apiError('未授权', 401, 401);

  const row = await getFileRow(id);
  if (!row) return apiError('文件不存在或已删除', 404, 404);
  if (!canAccess(row, actor)) return apiError('无权删除该文件', 403, 403);

  await deleteFile(id);
  await recordAudit({
    action: AUDIT.FILE_DELETE,
    actor: actor.auditActor,
    request,
    resourceType: 'file',
    resourceId: id,
    result: 'success',
    detail: { filename: row.filename },
  });
  return apiSuccess({ file_id: id }, '已删除');
}
