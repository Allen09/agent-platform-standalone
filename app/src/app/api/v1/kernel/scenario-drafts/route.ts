import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess, queryDb } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { isPlatformAdmin } from '@/kernel/policy/access';
import { createScenarioDraft } from '@/kernel/scenario/drafts';
import { SCENARIO_PACKS } from '@/scenarios/registry';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenario-drafts
 *   声明式草稿清单（pending），供业务人员确认「已保存、待审批」。
 *
 * POST /api/v1/kernel/scenario-drafts
 *   body: { template, params }
 *   创建 pending 版本；审批 / 灰度 / 回滚继续走既有
 *   `/api/v1/kernel/scenarios/{key}/versions`，不另造发布机制。
 */
export async function GET(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (!isPlatformAdmin(actor)) return apiError('只有平台管理员可以查看场景草稿', 403, 403);

  const { rows } = await queryDb<{
    scenario_key: string;
    version: string;
    checksum: string;
    created_at: Date | string;
    manifest: { declarative?: boolean; primary_shape?: string };
  }>(
    `SELECT scenario_key, version, checksum, created_at, manifest
       FROM kernel_scenario_versions
      WHERE status = 'pending' AND manifest->>'declarative' = 'true'
      ORDER BY created_at DESC
      LIMIT 100`,
  );
  return apiSuccess({
    items: rows.map((row) => ({
      scenario_key: row.scenario_key,
      version: row.version,
      checksum: row.checksum,
      primary_shape: row.manifest?.primary_shape ?? null,
      created_at: new Date(row.created_at).toISOString(),
    })),
  });
}

export async function POST(request: Request) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (!isPlatformAdmin(actor)) {
    return apiError('只有平台管理员可以创建场景草稿', 403, 403);
  }

  let body: { template?: unknown; params?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  if (typeof body.template !== 'string') return apiError('template 必填');
  const params =
    body.params && typeof body.params === 'object' && !Array.isArray(body.params)
      ? (body.params as Record<string, unknown>)
      : {};
  const key = typeof params.key === 'string' ? params.key.trim() : '';
  if (key && SCENARIO_PACKS.some((pack) => pack.manifest.key === key)) {
    return apiError(`场景 ${key} 是代码包场景，不能用声明式模板覆盖`, 1, 409);
  }

  try {
    const draft = await createScenarioDraft({ template: body.template, params }, actor.id);
    const tenantId = actor.tenant_id || 't-default';
    await createAuditApi({ scenarioKey: draft.scenarioKey, tenantId })
      .append({
        category: 'state_changed',
        action: 'scenario.draft_created',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario_version',
        resourceId: `${draft.scenarioKey}@${draft.version}`,
        payload: {
          template: body.template,
          checksum: draft.checksum,
          status: draft.status,
          tables: draft.tables,
          shapes: draft.admission.shapes,
          capabilities: draft.admission.capabilities,
        },
      })
      .catch(() => undefined);
    return apiSuccess({
      scenario_key: draft.scenarioKey,
      version: draft.version,
      checksum: draft.checksum,
      status: draft.status,
      tables: draft.tables,
      admission: draft.admission,
      next: {
        approve: `POST /api/v1/kernel/scenarios/${draft.scenarioKey}/versions { action: 'approve', version: '${draft.version}' }`,
        gray: `POST /api/v1/kernel/scenarios/${draft.scenarioKey}/versions { action: 'gray', version: '${draft.version}', percent }`,
        rollback: `POST /api/v1/kernel/scenarios/${draft.scenarioKey}/versions { action: 'rollback', version: '<target>' }`,
      },
    });
  } catch (err) {
    const details = (err as { details?: unknown })?.details;
    return apiError(err instanceof Error ? err.message : '创建草稿失败', 1, 400, details ?? null);
  }
}
