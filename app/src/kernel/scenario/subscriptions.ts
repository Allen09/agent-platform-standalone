import { queryDb } from '@/lib/db';
import { findAdmittedPack } from '../registry';

/**
 * 事件订阅管理（租户级）。
 *
 * 事实来源分两层：
 *   - 场景包 `pack.subscriptions`：发版决定的默认订阅；
 *   - 本表：租户级覆盖（enabled=TRUE 增订 / enabled=FALSE 退订）。
 *
 * 运行期有效订阅 = (默认 ∪ 租户增订) − 租户退订。
 * 每次形态 D 执行时现查本表，管理接口改动即时生效，不需要重建或重启。
 */
export interface TenantEventSubscriptionRow {
  tenant_id: string;
  scenario_key: string;
  event_key: string;
  enabled: boolean;
  updated_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export const EVENT_KEY_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;

/** 场景包声明的默认订阅（未准入的包返回空，不报错） */
export function declaredSubscriptions(scenarioKey: string): string[] {
  const pack = findAdmittedPack(scenarioKey);
  return Array.from(new Set(pack?.subscriptions ?? []));
}

export async function listTenantEventSubscriptions(
  scenarioKey: string,
  tenantId: string,
): Promise<TenantEventSubscriptionRow[]> {
  const { rows } = await queryDb<TenantEventSubscriptionRow>(
    `SELECT tenant_id, scenario_key, event_key, enabled, updated_by, created_at, updated_at
     FROM kernel_event_subscriptions
     WHERE tenant_id = $1 AND scenario_key = $2
     ORDER BY event_key ASC`,
    [tenantId, scenarioKey],
  );
  return rows;
}

export async function setTenantEventSubscription(input: {
  scenarioKey: string;
  tenantId: string;
  eventKey: string;
  enabled: boolean;
  actorId: string;
}): Promise<TenantEventSubscriptionRow> {
  const { rows } = await queryDb<TenantEventSubscriptionRow>(
    `INSERT INTO kernel_event_subscriptions
       (tenant_id, scenario_key, event_key, enabled, updated_by, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,NOW(),NOW())
     ON CONFLICT (tenant_id, scenario_key, event_key) DO UPDATE
       SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING tenant_id, scenario_key, event_key, enabled, updated_by, created_at, updated_at`,
    [input.tenantId, input.scenarioKey, input.eventKey, input.enabled, input.actorId],
  );
  return rows[0];
}

/** 删除租户覆盖：回落到场景包默认订阅，返回是否删到了行 */
export async function deleteTenantEventSubscription(input: {
  scenarioKey: string;
  tenantId: string;
  eventKey: string;
}): Promise<boolean> {
  const { rowCount } = await queryDb(
    `DELETE FROM kernel_event_subscriptions
     WHERE tenant_id = $1 AND scenario_key = $2 AND event_key = $3`,
    [input.tenantId, input.scenarioKey, input.eventKey],
  );
  return rowCount > 0;
}

export interface EffectiveSubscriptions {
  declared: string[];
  overrides: TenantEventSubscriptionRow[];
  effective: string[];
}

/**
 * 计算当前租户的有效订阅集合。
 *
 * `extraDeclared` 用于形态 D 运行期合并场景代码里的声明（spec.subscriptions），
 * 与管理接口读取的包级声明取并集，避免两处声明不一致时出现“能消费但查不到”。
 */
export async function resolveEffectiveSubscriptions(input: {
  scenarioKey: string;
  tenantId: string;
  extraDeclared?: string[];
}): Promise<EffectiveSubscriptions> {
  const overrides = await listTenantEventSubscriptions(input.scenarioKey, input.tenantId);
  const declared = Array.from(
    new Set([...declaredSubscriptions(input.scenarioKey), ...(input.extraDeclared ?? [])]),
  );
  const added = overrides.filter((row) => row.enabled).map((row) => row.event_key);
  const disabled = new Set(overrides.filter((row) => !row.enabled).map((row) => row.event_key));
  const effective = Array.from(new Set([...declared, ...added]))
    .filter((eventKey) => !disabled.has(eventKey))
    .sort();
  return { declared, overrides, effective };
}
