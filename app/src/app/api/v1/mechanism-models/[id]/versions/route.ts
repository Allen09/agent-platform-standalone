import { apiSuccess } from '@/lib/db';
import { authGuard, ensureCanWrite, faultResponse } from '@/lib/mechanism-http';
import { AUDIT, recordAudit } from '@/lib/audit';
import { createVersion, listVersions } from '@/lib/mechanism';

// GET /api/v1/mechanism-models/:id/versions
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  try {
    const { id } = await params;
    return apiSuccess(await listVersions(id));
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions GET');
  }
}

// POST /api/v1/mechanism-models/:id/versions - 基于已有版本创建草稿
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await authGuard(request);
  if (user instanceof Response) return user;
  const denied = ensureCanWrite(user);
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = (await request.json().catch(() => ({}))) as { base_version?: number; change_summary?: string };
    const created = await createVersion(
      id,
      typeof body.base_version === 'number' ? body.base_version : undefined,
      body.change_summary,
      user,
    );
    await recordAudit({
      action: AUDIT.MECHANISM_VERSION_CREATE,
      actor: user,
      request,
      resourceType: 'mechanism_model_version',
      resourceId: created.version.id,
      detail: { model_id: id, version: created.version.version, base_version: body.base_version ?? null },
    });
    return apiSuccess(created, '版本创建成功');
  } catch (e) {
    return faultResponse(e, 'mechanism-models/:id/versions POST');
  }
}
