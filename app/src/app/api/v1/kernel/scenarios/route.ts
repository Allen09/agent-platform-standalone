import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { listAdmittedPacks, resolveScenarioVersion } from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';
import { SCENARIO_PACKS } from '@/scenarios/registry';
import { ensureKernelBooted } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenarios
 * 列出本进程已准入的场景包（登录即可）。
 *
 * 平台目录共享，但每个场景附带「当前租户是否启用」与解析版本：
 * 被关掉的场景仍出现在目录里（供租户管理员重新开启），调用入口会在准入层拒绝。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  try {
    await ensureKernelBooted();
    const tenantId = tenantOf(actor);
    const packs = listAdmittedPacks();
    const settings =
      packs.length > 0
        ? await queryDb<{ scenario_key: string; enabled: boolean }>(
            `SELECT scenario_key, enabled FROM kernel_scenario_tenant_settings
             WHERE tenant_id = $1 AND scenario_key = ANY($2::text[])`,
            [tenantId, packs.map((pack) => pack.key)],
          )
        : { rows: [] as Array<{ scenario_key: string; enabled: boolean }> };
    const disabled = new Set(settings.rows.filter((row) => !row.enabled).map((row) => row.scenario_key));

    const scenarios = await Promise.all(
      packs.map(async (pack) => {
        const resolved = await resolveScenarioVersion(pack.key, tenantId).catch(() => null);
        return {
          ...pack,
          tenant_id: tenantId,
          tenant_enabled: !disabled.has(pack.key),
          resolved_version: resolved?.version ?? null,
          resolved_source: resolved?.source ?? null,
          carrier: SCENARIO_PACKS.some((item) => item.manifest.key === pack.key) ? 'code' : 'declarative',
        };
      }),
    );
    return apiSuccess({ scenarios });
  } catch (err) {
    console.error('[kernel/scenarios] bootstrap failed:', err);
    return apiError(err instanceof Error ? err.message : '场景准入失败', 1, 500);
  }
}
