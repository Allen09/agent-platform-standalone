import { getCurrentUser } from '@/lib/auth';
import { apiError, apiSuccess } from '@/lib/db';
import { createAuditApi } from '@/kernel/audit';
import { broadcastEvent } from '@/kernel/notify';
import {
  approveVersion,
  listAdmittedVersions,
  requireQualityGate,
  toErrorResponse,
  listVersions,
  pauseGrayVersion,
  recordGrayEvent,
  resumeGrayVersion,
  rollbackGrayVersion,
  rollbackVersion,
  setGrayPercent,
  setVersionEnabled,
} from '@/kernel';
import { tenantOf } from '@/lib/kernel-console';
import { describeProposalContract } from '@/kernel/proposal/contract';
import { reloadKernelBootstrap } from '@/scenarios/bootstrap';

export const runtime = 'nodejs';

/**
 * GET /api/v1/kernel/scenarios/{key}/versions
 *
 * 版本清单（含校验和 / 批准状态 / 灰度比例 / 当前指针）。
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);

  const { key } = await params;
  const versions = await listVersions(key);
  return apiSuccess({
    scenario_key: key,
    versions: versions.map((row) => ({
      scenario_key: row.scenario_key,
      version: row.version,
      checksum: row.checksum,
      status: row.status,
      enabled: row.enabled,
      gray_percent: row.gray_percent,
      gray_status: row.gray_status,
      gray_started_at: row.gray_started_at ? new Date(row.gray_started_at).toISOString() : null,
      gray_paused_at: row.gray_paused_at ? new Date(row.gray_paused_at).toISOString() : null,
      gray_pause_reason: row.gray_pause_reason,
      is_current: row.is_current,
      approved_by: row.approved_by,
      approved_at: row.approved_at ? new Date(row.approved_at).toISOString() : null,
      output_contract: describeProposalContract(row.manifest),
    })),
  });
}

/**
 * POST /api/v1/kernel/scenarios/{key}/versions
 *
 * body: { action: 'approve'|'rollback'|'gray'|'enable'|'disable', version, percent? }
 *
 * - approve：批准待审版本；
 * - rollback：把当前指针切到目标版本并立即重新加载（单场景回滚）；
 * - gray：设置灰度比例；
 * - enable/disable：停用某个版本（不影响其它版本）。
 * 全部仅 admin，并写审计（带操作者租户）。
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const actor = await getCurrentUser(request).catch(() => null);
  if (!actor) return apiError('未登录', 401, 401);
  if (actor.role !== 'admin') return apiError('只有管理员可以变更场景版本', 403, 403);

  const { key } = await params;
  let body: {
    action?: unknown;
    version?: unknown;
    percent?: unknown;
    reason?: unknown;
    previous_percent?: unknown;
  } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return apiError('请求体必须是 JSON');
  }
  const action = String(body.action ?? '');
  const version = String(body.version ?? '');
  if (!version) return apiError('version 必填');

  const tenantId = tenantOf(actor);
  const audit = createAuditApi({ scenarioKey: key, tenantId });

  try {
    if (action === 'approve') {
      // 场景激活前置质量闸门：block 结论直接拒绝批准
      try {
        await requireQualityGate({
          tenantId,
          targetType: 'scenario',
          targetKey: key,
          candidateVersion: version,
          actor: { id: actor.id, role: actor.role },
        });
      } catch (err) {
        const mapped = toErrorResponse(err);
        return Response.json(mapped.body, { status: mapped.status });
      }
      const row = await approveVersion({ scenarioKey: key, version, actorId: actor.id });
      // 新批准的版本要立刻可被灰度选中，重新准入一次（幂等）
      await reloadKernelBootstrap();
      await audit.append({
        category: 'state_changed',
        action: 'scenario.version_approved',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario_version',
        resourceId: `${key}@${version}`,
        payload: { version, checksum: row.checksum },
      });
      return apiSuccess({
        scenario_key: key,
        version,
        status: row.status,
        loaded_versions: listAdmittedVersions(key),
      });
    }

    if (action === 'rollback') {
      const row = await rollbackVersion({ scenarioKey: key, version, actorId: actor.id });
      await reloadKernelBootstrap();
      await audit.append({
        category: 'state_changed',
        action: 'scenario.version_rollback',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario_version',
        resourceId: `${key}@${version}`,
        payload: { version, checksum: row.checksum },
      });
      try {
        await broadcastEvent({
          eventKey: 'scenario.version_rolled_back',
          title: `场景版本回退：${key}@${version}`,
          body: `当前指针已切回 ${version}`,
          payload: { scenario_key: key, version, actor_id: actor.id },
          resourceType: 'kernel_scenario_version',
          resourceId: `${key}@${version}`,
        });
      } catch (notifyErr) {
        console.warn(
          '[kernel/versions] rollback notify failed:',
          notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        );
      }
      return apiSuccess({ scenario_key: key, version, is_current: true });
    }

    if (action === 'gray' || action === 'gray_ramp') {
      const percent = Number(body.percent);
      if (!Number.isInteger(percent)) return apiError('percent 必须是 0-100 的整数');
      // 确保灰度目标版本已被加载（首次放量前自动重载一次）
      if (!listAdmittedVersions(key).includes(version)) {
        await reloadKernelBootstrap();
      }
      const row = await setGrayPercent({ scenarioKey: key, version, percent });
      if (!listAdmittedVersions(key).includes(version)) {
        return apiError(
          `灰度目标版本未随包发布或校验和不一致，无法加载：${version}`,
          1,
          409,
        );
      }
      await recordGrayEvent({
        tenantId,
        scenarioKey: key,
        version,
        action: 'ramp',
        percent,
        actorId: actor.id,
      });
      await audit.append({
        category: 'decision',
        action: 'scenario.gray_updated',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario_version',
        resourceId: `${key}@${version}`,
        payload: {
          version,
          gray_percent: row.gray_percent,
          gray_status: row.gray_status,
          previous_percent: body.previous_percent ?? null,
        },
      });
      return apiSuccess({
        scenario_key: key,
        version,
        gray_percent: row.gray_percent,
        gray_status: row.gray_status,
      });
    }

    if (action === 'gray_pause' || action === 'gray_resume') {
      const paused = action === 'gray_pause';
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : paused
            ? '人工暂停灰度'
            : '人工恢复灰度';
      const row = paused
        ? await pauseGrayVersion({ scenarioKey: key, version, reason })
        : await resumeGrayVersion({ scenarioKey: key, version });
      await recordGrayEvent({
        tenantId,
        scenarioKey: key,
        version,
        action: paused ? 'pause' : 'resume',
        percent: row.gray_percent,
        actorId: actor.id,
        reason,
      });
      await audit.append({
        category: 'manual_intervention',
        action: paused ? 'scenario.gray_paused' : 'scenario.gray_resumed',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario_version',
        resourceId: `${key}@${version}`,
        payload: { version, gray_percent: row.gray_percent, gray_status: row.gray_status, reason },
      });
      return apiSuccess({
        scenario_key: key,
        version,
        gray_percent: row.gray_percent,
        gray_status: row.gray_status,
      });
    }

    if (action === 'gray_rollback') {
      const reason =
        typeof body.reason === 'string' && body.reason.trim()
          ? body.reason.trim()
          : '人工一键回滚灰度';
      const row = await rollbackGrayVersion({ scenarioKey: key, version, reason });
      await recordGrayEvent({
        tenantId,
        scenarioKey: key,
        version,
        action: 'rollback',
        percent: 0,
        actorId: actor.id,
        reason,
      });
      await audit.append({
        category: 'manual_intervention',
        action: 'scenario.gray_rolled_back',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario_version',
        resourceId: `${key}@${version}`,
        payload: { version, gray_percent: 0, gray_status: row.gray_status, reason },
      });
      try {
        await broadcastEvent({
          eventKey: 'scenario.version_rolled_back',
          title: `灰度回退：${key}@${version}`,
          body: reason,
          payload: { scenario_key: key, version, percent: 0, actor_id: actor.id },
          resourceType: 'kernel_scenario_version',
          resourceId: `${key}@${version}`,
        });
      } catch (notifyErr) {
        console.warn(
          '[kernel/versions] gray rollback notify failed:',
          notifyErr instanceof Error ? notifyErr.message : String(notifyErr),
        );
      }
      return apiSuccess({
        scenario_key: key,
        version,
        gray_percent: row.gray_percent,
        gray_status: row.gray_status,
      });
    }

    if (action === 'enable' || action === 'disable') {
      const row = await setVersionEnabled({ scenarioKey: key, version, enabled: action === 'enable' });
      await audit.append({
        category: 'state_changed',
        action: action === 'enable' ? 'scenario.version_enabled' : 'scenario.version_disabled',
        actor: { id: actor.id, role: actor.role },
        resourceType: 'kernel_scenario_version',
        resourceId: `${key}@${version}`,
        payload: { version, enabled: row.enabled },
      });
      return apiSuccess({ scenario_key: key, version, enabled: row.enabled });
    }

    return apiError('action 必须是 approve / rollback / gray / gray_pause / gray_resume / gray_rollback / enable / disable');
  } catch (err) {
    return apiError(err instanceof Error ? err.message : '版本操作失败', 1, 409);
  }
}
