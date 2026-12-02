import { queryDb } from '@/lib/db';
import { SHAPE_AVAILABILITY, type ShapeType } from '../contracts';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';

/**
 * 发布控制面：形态开关（shape_flags）与 kill switch（三作用域）。
 *
 * 语义统一为「enabled=false 即停用」：
 *   - kernel_kill_switches.scope_type ∈ scenario | shape | metric，命中即拒绝新实例；
 *   - shape_flags 缺行视为启用；关闭时只有 whitelist_orgs 内的组织可继续创建实例。
 *
 * 判定函数 evaluateReleaseGate 是纯函数，便于单测；DB 读取只在 loadReleaseGate。
 */

export type KillSwitchScope = 'scenario' | 'shape' | 'metric';

export const KILL_SWITCH_SCOPES: KillSwitchScope[] = ['scenario', 'shape', 'metric'];

export function isKillSwitchScope(value: unknown): value is KillSwitchScope {
  return typeof value === 'string' && (KILL_SWITCH_SCOPES as string[]).includes(value);
}

export interface KillSwitchRow {
  scope_type: KillSwitchScope;
  scope_key: string;
  enabled: boolean;
  reason: string | null;
  tenant_id?: string;
  created_at?: string | Date | null;
}

export interface ShapeFlagRow {
  shape: string;
  enabled: boolean;
  whitelist_orgs?: unknown;
  reason: string | null;
  updated_by?: string | null;
  updated_at?: string | Date | null;
}

export interface ReleaseGateInput {
  manifest: { key: string; primary_shape: string; metrics?: string[] };
  switches: Array<Pick<KillSwitchRow, 'scope_type' | 'scope_key' | 'enabled' | 'reason'>>;
  shapeFlag?: { enabled: boolean; whitelist_orgs?: unknown; reason?: string | null } | null;
  orgUnitId?: string | null;
}

/** 拒绝原因：scope=shape_flag 表示形态开关命中，其余对应 kill switch 作用域 */
export interface ReleaseGateDenial {
  scope: KillSwitchScope | 'shape_flag';
  scope_key: string;
  reason: string | null;
}

function readWhitelist(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * 新实例创建前的发布闸门（纯函数）。
 * 返回 null 表示放行；否则返回命中的停用项，供写审计与抛错。
 */
export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseGateDenial | null {
  const { manifest, switches, shapeFlag, orgUnitId } = input;
  const disabled = (scope: KillSwitchScope, key: string) =>
    switches.find(
      (item) => item.scope_type === scope && item.scope_key === key && item.enabled === false,
    );

  const scenario = disabled('scenario', manifest.key);
  if (scenario) {
    return { scope: 'scenario', scope_key: scenario.scope_key, reason: scenario.reason ?? null };
  }

  if (shapeFlag && shapeFlag.enabled === false) {
    const whitelist = readWhitelist(shapeFlag.whitelist_orgs);
    const allowed = orgUnitId !== null && orgUnitId !== undefined && whitelist.includes(orgUnitId);
    if (!allowed) {
      return {
        scope: 'shape_flag',
        scope_key: manifest.primary_shape,
        reason: shapeFlag.reason ?? null,
      };
    }
  }

  const shape = disabled('shape', manifest.primary_shape);
  if (shape) {
    return { scope: 'shape', scope_key: shape.scope_key, reason: shape.reason ?? null };
  }

  for (const metric of manifest.metrics ?? []) {
    const hit = disabled('metric', metric);
    if (hit) {
      return { scope: 'metric', scope_key: hit.scope_key, reason: hit.reason ?? null };
    }
  }

  return null;
}

/** 读取当前发布闸门结论：一次性取 scenario / shape / metric 三作用域 + 形态开关 */
export async function loadReleaseGate(
  manifest: { key: string; primary_shape: string; metrics?: string[] },
  orgUnitId?: string | null,
): Promise<ReleaseGateDenial | null> {
  const metrics = manifest.metrics ?? [];
  const [switches, flags] = await Promise.all([
    queryDb<Pick<KillSwitchRow, 'scope_type' | 'scope_key' | 'enabled' | 'reason'>>(
      `SELECT scope_type, scope_key, enabled, reason
         FROM kernel_kill_switches
        WHERE (scope_type = 'scenario' AND scope_key = $1)
           OR (scope_type = 'shape' AND scope_key = $2)
           OR (scope_type = 'metric' AND scope_key = ANY($3::text[]))`,
      [manifest.key, manifest.primary_shape, metrics],
    ),
    queryDb<{ enabled: boolean; whitelist_orgs: unknown; reason: string | null }>(
      `SELECT enabled, whitelist_orgs, reason
         FROM shape_flags WHERE shape = $1 LIMIT 1`,
      [manifest.primary_shape],
    ),
  ]);

  return evaluateReleaseGate({
    manifest,
    switches: switches.rows,
    shapeFlag: flags.rows[0] ?? null,
    orgUnitId: orgUnitId ?? null,
  });
}

// ========== 形态开关 ==========

export interface ShapeFlagView {
  shape: ShapeType;
  label: string;
  available: boolean;
  since: string;
  enabled: boolean;
  whitelist_orgs: string[];
  reason: string | null;
  updated_by: string | null;
  updated_at: string | null;
}

function iso(value: string | Date | null | undefined): string | null {
  return value ? new Date(value).toISOString() : null;
}

export async function listShapeFlags(): Promise<ShapeFlagView[]> {
  const { rows } = await queryDb<ShapeFlagRow>(
    `SELECT shape, enabled, whitelist_orgs, reason, updated_by, updated_at FROM shape_flags`,
  );
  const byShape = new Map(rows.map((row) => [row.shape, row]));
  return (Object.keys(SHAPE_AVAILABILITY) as ShapeType[]).map((shape) => {
    const meta = SHAPE_AVAILABILITY[shape];
    const row = byShape.get(shape);
    return {
      shape,
      label: meta.label,
      available: meta.available,
      since: meta.since,
      // 缺行视为启用（历史部署不需要回填）
      enabled: row ? row.enabled : true,
      whitelist_orgs: readWhitelist(row?.whitelist_orgs),
      reason: row?.reason ?? null,
      updated_by: row?.updated_by ?? null,
      updated_at: iso(row?.updated_at ?? null),
    };
  });
}

export async function setShapeFlag(input: {
  shape: string;
  enabled: boolean;
  whitelistOrgs?: string[];
  reason?: string | null;
  actor: { id: string; role: string };
  tenantId: string;
}): Promise<ShapeFlagView> {
  const shape = input.shape as ShapeType;
  if (!SHAPE_AVAILABILITY[shape]) {
    throw new KernelError('RELEASE_SCOPE_INVALID', `未知形态：${input.shape}`, {
      details: { shape: input.shape },
    });
  }
  const whitelist = (input.whitelistOrgs ?? []).map((item) => String(item));
  await queryDb(
    `INSERT INTO shape_flags (shape, enabled, whitelist_orgs, reason, updated_by, tenant_id, updated_at)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6,NOW())
     ON CONFLICT (shape) DO UPDATE
       SET enabled = EXCLUDED.enabled,
           whitelist_orgs = EXCLUDED.whitelist_orgs,
           reason = EXCLUDED.reason,
           updated_by = EXCLUDED.updated_by,
           tenant_id = EXCLUDED.tenant_id,
           updated_at = NOW()`,
    [
      shape,
      input.enabled,
      JSON.stringify(whitelist),
      input.reason ?? null,
      input.actor.id,
      input.tenantId,
    ],
  );

  await createAuditApi({ scenarioKey: 'kernel.release', tenantId: input.tenantId }).append({
    category: 'state_changed',
    action: input.enabled ? 'shape.enabled' : 'shape.disabled',
    actor: input.actor,
    resourceType: 'shape_flag',
    resourceId: shape,
    payload: {
      shape,
      enabled: input.enabled,
      whitelist_orgs: whitelist,
      reason: input.reason ?? null,
    },
  });

  const flags = await listShapeFlags();
  return flags.find((item) => item.shape === shape) as ShapeFlagView;
}

// ========== kill switch ==========

export async function listKillSwitches(): Promise<KillSwitchRow[]> {
  const { rows } = await queryDb<KillSwitchRow>(
    `SELECT scope_type, scope_key, enabled, reason, tenant_id, created_at
       FROM kernel_kill_switches
      ORDER BY scope_type ASC, scope_key ASC`,
  );
  return rows.map((row) => ({
    ...row,
    created_at: iso(row.created_at),
  }));
}

export async function setKillSwitch(input: {
  scopeType: unknown;
  scopeKey: unknown;
  enabled: boolean;
  reason?: string | null;
  actor: { id: string; role: string };
  tenantId: string;
}): Promise<KillSwitchRow> {
  if (!isKillSwitchScope(input.scopeType)) {
    throw new KernelError('RELEASE_SCOPE_INVALID', 'scope_type 只能是 scenario / shape / metric', {
      details: { scope_type: input.scopeType ?? null },
    });
  }
  const scopeKey = typeof input.scopeKey === 'string' ? input.scopeKey.trim() : '';
  if (!scopeKey) {
    throw new KernelError('RELEASE_SCOPE_INVALID', 'scope_key 必填', {
      details: { scope_type: input.scopeType },
    });
  }

  await queryDb(
    `INSERT INTO kernel_kill_switches (scope_type, scope_key, reason, enabled, tenant_id)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (scope_type, scope_key) DO UPDATE
       SET reason = EXCLUDED.reason,
           enabled = EXCLUDED.enabled,
           tenant_id = EXCLUDED.tenant_id`,
    [input.scopeType, scopeKey, input.reason ?? null, input.enabled, input.tenantId],
  );

  await createAuditApi({ scenarioKey: 'kernel.release', tenantId: input.tenantId }).append({
    category: 'state_changed',
    action: input.enabled ? 'kill_switch.released' : 'kill_switch.engaged',
    actor: input.actor,
    resourceType: 'kernel_kill_switch',
    resourceId: `${input.scopeType}:${scopeKey}`,
    payload: {
      scope_type: input.scopeType,
      scope_key: scopeKey,
      enabled: input.enabled,
      reason: input.reason ?? null,
    },
  });

  return {
    scope_type: input.scopeType,
    scope_key: scopeKey,
    enabled: input.enabled,
    reason: input.reason ?? null,
    tenant_id: input.tenantId,
  };
}
