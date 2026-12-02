import { queryDb } from '@/lib/db';
import type { MeterApi, MeterMetric, MeterReservation } from '../contracts';
import { KernelError } from '../errors';
import { newId } from '../util';

/** 计量窗口：按实例终身累计（实例本身就是计量作用域） */
const WINDOW_START = new Date(Date.UTC(1970, 0, 1)).toISOString();

/**
 * 统一计量账本（tool_calls / event_consumptions / cost_units）。
 *
 * 唯一入口：工具出口与形态 runner 都通过这个 API 记账，场景不得各自计数。
 * 语义是「预扣 → 提交/释放」：
 *   - reserve：先占额度（有策略上限时超额直接 QUOTA_EXCEEDED）；
 *   - commit：预留转已用（幂等：只有 reserved 状态能转）；
 *   - release：动作没真正发生（鉴权失败/超时前退出）时退回额度。
 *
 * 计入账本的都是「实际发生」的动作，预算判断仍由形态自己的 guard 负责，
 * 两者互不替代：guard 拦执行，meter 记事实。
 */
export function createMeterApi(input: {
  tenantId: string;
  scenarioKey: string;
  getInstanceId: () => string | null;
}): MeterApi {
  const { tenantId, scenarioKey, getInstanceId } = input;
  const scopeOf = (): string => getInstanceId() ?? '';

  async function limitOf(metric: MeterMetric): Promise<number | null> {
    const { rows } = await queryDb<{ limit_amount: string | number }>(
      `SELECT limit_amount FROM kernel_quota_policies
       WHERE scenario_key = $1 AND metric = $2 ORDER BY created_at ASC LIMIT 1`,
      [scenarioKey, metric],
    );
    return rows[0] ? Number(rows[0].limit_amount) : null;
  }

  async function bumpReserved(metric: MeterMetric, amount: number): Promise<boolean> {
    const instanceId = scopeOf();
    const limit = await limitOf(metric);
    const { rows } = await queryDb<{ id: string }>(
      `INSERT INTO kernel_usage_ledger
         (id, tenant_id, scenario_key, instance_id, metric, window_start, reserved, consumed)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0)
       ON CONFLICT (tenant_id, scenario_key, instance_id, metric, window_start)
       DO UPDATE SET reserved = kernel_usage_ledger.reserved + EXCLUDED.reserved, updated_at = NOW()
       WHERE $8::numeric IS NULL
          OR kernel_usage_ledger.reserved + kernel_usage_ledger.consumed + EXCLUDED.reserved <= $8::numeric
       RETURNING id`,
      [newId('kul'), tenantId, scenarioKey, instanceId, metric, WINDOW_START, amount, limit],
    );
    return Boolean(rows[0]);
  }

  return {
    async reserve(metric, amount) {
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new KernelError('QUOTA_EXCEEDED', '计量预扣数量必须为正数', { details: { metric, amount } });
      }
      const ok = await bumpReserved(metric, amount);
      if (!ok) {
        throw new KernelError('QUOTA_EXCEEDED', `计量额度不足：${metric}`, {
          details: { tenantId, scenarioKey, metric, amount },
        });
      }
      const id = newId('kmr');
      await queryDb(
        `INSERT INTO kernel_usage_reservations
           (id, tenant_id, scenario_key, instance_id, metric, window_start, amount, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'reserved')`,
        [id, tenantId, scenarioKey, scopeOf(), metric, WINDOW_START, amount],
      );
      return { id, metric, amount, instanceId: scopeOf() } satisfies MeterReservation;
    },

    async commit(reservation) {
      await queryDb(
        `WITH moved AS (
           UPDATE kernel_usage_reservations
           SET status = 'committed', updated_at = NOW()
           WHERE id = $1 AND tenant_id = $2 AND status = 'reserved'
           RETURNING metric, amount, scenario_key, instance_id, window_start
         )
         UPDATE kernel_usage_ledger l
         SET reserved = GREATEST(l.reserved - moved.amount, 0),
             consumed = l.consumed + moved.amount,
             updated_at = NOW()
         FROM moved
         WHERE l.tenant_id = $2 AND l.scenario_key = moved.scenario_key
           AND l.instance_id = moved.instance_id AND l.metric = moved.metric
           AND l.window_start = moved.window_start`,
        [reservation.id, tenantId],
      );
    },

    async release(reservation) {
      await queryDb(
        `WITH moved AS (
           UPDATE kernel_usage_reservations
           SET status = 'released', updated_at = NOW()
           WHERE id = $1 AND tenant_id = $2 AND status = 'reserved'
           RETURNING metric, amount, scenario_key, instance_id, window_start
         )
         UPDATE kernel_usage_ledger l
         SET reserved = GREATEST(l.reserved - moved.amount, 0), updated_at = NOW()
         FROM moved
         WHERE l.tenant_id = $2 AND l.scenario_key = moved.scenario_key
           AND l.instance_id = moved.instance_id AND l.metric = moved.metric
           AND l.window_start = moved.window_start`,
        [reservation.id, tenantId],
      );
    },

    async settle(reservation, actual) {
      const amount = Number.isFinite(actual) && actual > 0 ? actual : 0;
      await queryDb(
        `WITH moved AS (
           UPDATE kernel_usage_reservations
           SET status = 'committed', amount = $3, updated_at = NOW()
           WHERE id = $1 AND tenant_id = $2 AND status = 'reserved'
           RETURNING metric, amount, scenario_key, instance_id, window_start
         )
         UPDATE kernel_usage_ledger l
         SET reserved = GREATEST(l.reserved - $4, 0),
             consumed = l.consumed + $3,
             updated_at = NOW()
         FROM moved
         WHERE l.tenant_id = $2 AND l.scenario_key = moved.scenario_key
           AND l.instance_id = moved.instance_id AND l.metric = moved.metric
           AND l.window_start = moved.window_start`,
        [reservation.id, tenantId, amount, reservation.amount],
      );
    },

    async record(metric, amount) {
      if (!Number.isFinite(amount) || amount <= 0) return;
      const instanceId = scopeOf();
      const limit = await limitOf(metric);
      const { rows } = await queryDb<{ id: string }>(
        `INSERT INTO kernel_usage_ledger
           (id, tenant_id, scenario_key, instance_id, metric, window_start, reserved, consumed)
         VALUES ($1,$2,$3,$4,$5,$6,0,$7)
         ON CONFLICT (tenant_id, scenario_key, instance_id, metric, window_start)
         DO UPDATE SET consumed = kernel_usage_ledger.consumed + EXCLUDED.consumed, updated_at = NOW()
         WHERE $8::numeric IS NULL
            OR kernel_usage_ledger.reserved + kernel_usage_ledger.consumed + EXCLUDED.consumed <= $8::numeric
         RETURNING id`,
        [newId('kul'), tenantId, scenarioKey, instanceId, metric, WINDOW_START, amount, limit],
      );
      if (!rows[0] && limit !== null) {
        throw new KernelError('QUOTA_EXCEEDED', `计量额度不足：${metric}`, {
          details: { tenantId, scenarioKey, metric, amount, limit },
        });
      }
    },

    async used(metric) {
      const { rows } = await queryDb<{ used: string | null }>(
        `SELECT (reserved + consumed) AS used FROM kernel_usage_ledger
         WHERE tenant_id = $1 AND scenario_key = $2 AND instance_id = $3 AND metric = $4
           AND window_start = $5 LIMIT 1`,
        [tenantId, scenarioKey, scopeOf(), metric, WINDOW_START],
      );
      return Number(rows[0]?.used ?? 0);
    },
  };
}
