import { queryDb } from '@/lib/db';
import type { KernelActor, QuotaApi, QuotaReservation, ScenarioManifest } from '../contracts';
import { KernelError } from '../errors';
import { newId } from '../util';

interface PolicyRow {
  id: string;
  metric: string;
  scope_type: string;
  scope_key: string;
  window_kind: string;
  limit_amount: string | number;
  action: string;
}

function windowStart(window: string, now = new Date()): Date {
  if (window === 'day') {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  }
  if (window === 'month') {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  }
  return new Date(Date.UTC(1970, 0, 1));
}

/**
 * 配额与计量（预扣制）。
 *
 * - 策略来自 manifest，准入时写入 kernel_quota_policies（内核只认自己的表）；
 * - 预扣用单条 upsert 的 WHERE 条件做原子闸门，不需要额外锁；
 * - 场景不关心窗口、并发扣减、账目；场景必须做的是「先 reserve 再跑，结束后 commit/release」。
 *
 * K1 使用方：报销场景的 runs 配额（user/day）。金额配额在 K3 形态 C 接入。
 */
export function createQuotaApi(input: {
  scenarioKey: string;
  actor: KernelActor;
  tenantId: string;
  getOrgUnitId: () => string | null;
  getInstanceId: () => string | null;
}): QuotaApi {
  const { scenarioKey, actor, tenantId, getOrgUnitId, getInstanceId } = input;

  function scopeKeyOf(policy: PolicyRow): string {
    switch (policy.scope_type) {
      case 'user':
        return actor.id;
      case 'org': {
        const org = getOrgUnitId();
        if (!org) {
          throw new KernelError('QUOTA_SCOPE_MISSING', '按组织计量但当前实例没有组织归属', {
            details: { scenarioKey, metric: policy.metric },
          });
        }
        return org;
      }
      case 'instance': {
        const instanceId = getInstanceId();
        if (!instanceId) {
          throw new KernelError('QUOTA_SCOPE_MISSING', '按实例计量但实例尚未创建', {
            details: { scenarioKey, metric: policy.metric },
          });
        }
        return instanceId;
      }
      default:
        return scenarioKey;
    }
  }

  async function policiesFor(metric: string): Promise<PolicyRow[]> {
    const { rows } = await queryDb<PolicyRow>(
      `SELECT id, metric, scope_type, scope_key, window_kind, limit_amount, action
       FROM kernel_quota_policies
       WHERE scenario_key = $1 AND metric = $2`,
      [scenarioKey, metric],
    );
    if (rows.length === 0) {
      throw new KernelError('QUOTA_POLICY_NOT_FOUND', `场景未声明指标配额：${metric}`, {
        details: { scenarioKey, metric },
      });
    }
    return rows;
  }

  return {
    async reserve({ metric, amount }): Promise<QuotaReservation> {
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new KernelError('QUOTA_EXCEEDED', '配额预扣数量必须为正数', { details: { metric, amount } });
      }
      const policies = await policiesFor(metric);
      const policy = policies[0];
      const limit = Number(policy.limit_amount);
      const scopeKey = scopeKeyOf(policy);
      const start = windowStart(policy.window_kind);

      if (amount > limit) {
        throw new KernelError('QUOTA_EXCEEDED', `配额不足：${metric} 单次需求 ${amount} 超过上限 ${limit}`, {
          details: { scenarioKey, metric, limit, requested: amount, action: policy.action },
        });
      }

      const id = newId('kqu');
      const { rows } = await queryDb<{ id: string }>(
        `INSERT INTO kernel_quota_usage
           (id, tenant_id, policy_id, scope_type, scope_key, metric, window_start, reserved, consumed)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,0)
         ON CONFLICT (tenant_id, policy_id, scope_key, window_start)
         DO UPDATE SET reserved = kernel_quota_usage.reserved + EXCLUDED.reserved,
                       updated_at = NOW()
         WHERE kernel_quota_usage.reserved + kernel_quota_usage.consumed + EXCLUDED.reserved <= $9
         RETURNING id`,
        [id, tenantId, policy.id, policy.scope_type, scopeKey, metric, start.toISOString(), amount, limit],
      );

      if (!rows[0]) {
        throw new KernelError('QUOTA_EXCEEDED', `配额已用尽：${metric}（上限 ${limit}）`, {
          details: { scenarioKey, metric, limit, scopeType: policy.scope_type, scopeKey },
        });
      }

      return {
        id: rows[0].id,
        policyId: policy.id,
        metric,
        scopeType: policy.scope_type,
        scopeKey,
        windowStart: start.toISOString(),
        amount,
      };
    },

    async commit(reservation: QuotaReservation): Promise<void> {
      // 重复 commit 是幂等的：条件更新只在 reserved 足够时生效
      await queryDb(
        `UPDATE kernel_quota_usage
         SET reserved = GREATEST(reserved - $3, 0),
             consumed = consumed + $3,
             updated_at = NOW()
         WHERE id = $1 AND policy_id = $2 AND reserved >= $3 AND tenant_id = $4`,
        [reservation.id, reservation.policyId, reservation.amount, tenantId],
      );
    },

    async release(reservation: QuotaReservation): Promise<void> {
      await queryDb(
        `UPDATE kernel_quota_usage
         SET reserved = GREATEST(reserved - $3, 0), updated_at = NOW()
         WHERE id = $1 AND policy_id = $2 AND tenant_id = $4`,
        [reservation.id, reservation.policyId, reservation.amount, tenantId],
      );
    },

    async settle(reservation: QuotaReservation, actual: number): Promise<void> {
      const amount = Number.isFinite(actual) && actual > 0 ? actual : 0;
      await queryDb(
        `UPDATE kernel_quota_usage
         SET reserved = GREATEST(reserved - $3, 0),
             consumed = consumed + $4,
             updated_at = NOW()
         WHERE id = $1 AND policy_id = $2 AND tenant_id = $5`,
        [reservation.id, reservation.policyId, reservation.amount, amount, tenantId],
      );
    },

    async check(metric) {
      const policies = await policiesFor(metric);
      const policy = policies[0];
      const scopeKey = scopeKeyOf(policy);
      const start = windowStart(policy.window_kind);
      const { rows } = await queryDb<{ used: string | null }>(
        `SELECT (reserved + consumed) AS used
         FROM kernel_quota_usage
         WHERE policy_id = $1 AND scope_key = $2 AND window_start = $3 AND tenant_id = $4`,
        [policy.id, scopeKey, start.toISOString(), tenantId],
      );
      const limit = Number(policy.limit_amount);
      const used = Number(rows[0]?.used ?? 0);
      return { allowed: used < limit, limit, used };
    },
  };
}

/** 准入期调用：把 manifest.quotas 落到内核表（幂等） */
export async function ensureQuotaPolicies(manifest: ScenarioManifest): Promise<void> {
  for (const quota of manifest.quotas) {
    const id = `kqp_${manifest.key}_${quota.metric}_${quota.scope}_${quota.window}`.replace(/[^a-zA-Z0-9_]/g, '_');
    await queryDb(
      `INSERT INTO kernel_quota_policies
         (id, scenario_key, metric, scope_type, scope_key, window_kind, limit_amount, action)
       VALUES ($1,$2,$3,$4,'*',$5,$6,$7)
       ON CONFLICT (id) DO UPDATE
         SET metric = EXCLUDED.metric,
             scope_type = EXCLUDED.scope_type,
             window_kind = EXCLUDED.window_kind,
             limit_amount = EXCLUDED.limit_amount,
             action = EXCLUDED.action,
             updated_at = NOW()`,
      [id, manifest.key, quota.metric, quota.scope, quota.window, quota.limit, quota.action],
    );
  }
}
