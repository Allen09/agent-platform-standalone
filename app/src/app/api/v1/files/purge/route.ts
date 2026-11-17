import { NextRequest } from 'next/server';
import { ensureAuthSchema, getCurrentUser, requireRole } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { getFileStorageStats, initFileMaintenance, runFileMaintenance } from '@/lib/file-maintenance';

export const runtime = 'nodejs';

// GET /api/v1/files/purge —— 存储概览（admin；?scan_orphans=1 时扫描磁盘孤儿）
export async function GET(request: NextRequest) {
  initFileMaintenance();
  await ensureAuthSchema();
  const user = await getCurrentUser(request);
  if (!user) return apiError('未登录或会话已过期', 401, 401);
  const roleErr = requireRole(user, 'admin');
  if (roleErr) return roleErr;

  const { searchParams } = new URL(request.url);
  try {
    const stats = await getFileStorageStats({
      scanOrphans: searchParams.get('scan_orphans') === '1',
      orphanMinAgeHours: Number(searchParams.get('orphan_min_age_hours')) || undefined,
    });
    return apiSuccess(stats);
  } catch (err) {
    console.error('[files/purge GET] error:', err);
    return apiError('读取文件存储概览失败', 1, 500);
  }
}

// POST /api/v1/files/purge —— 立即执行清理（admin；body 可选 dry_run / include_orphans / limit）
export async function POST(request: NextRequest) {
  initFileMaintenance();
  await ensureAuthSchema();
  const user = await getCurrentUser(request);
  if (!user) return apiError('未登录或会话已过期', 401, 401);
  const roleErr = requireRole(user, 'admin');
  if (roleErr) return roleErr;

  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const dryRun = body?.dry_run === true;
  const includeOrphans = body?.include_orphans !== false;
  const limit = Number(body?.limit) || undefined;
  const orphanMinAgeHours = Number(body?.orphan_min_age_hours) || undefined;

  try {
    const result = await runFileMaintenance({
      dryRun,
      includeOrphans,
      limit,
      orphanMinAgeHours,
      actor: { id: user.id, email: user.email, role: user.role },
      source: 'api',
    });
    return apiSuccess(
      result,
      dryRun
        ? `预演完成：将清理 ${result.expired.purged} 个过期文件、${result.orphans.removed} 个孤儿文件`
        : `清理完成：过期 ${result.expired.purged} 个、孤儿 ${result.orphans.removed} 个`,
    );
  } catch (err) {
    console.error('[files/purge POST] error:', err);
    return apiError('执行文件清理失败', 1, 500);
  }
}
