import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { notifyEvent } from './index';

/**
 * 异常回退「通知对象」的统一下发。
 *
 * manifest.safe_revert.notify 声明角色或指定人后，内核在
 *   补偿失败 / 安全回退 / 死信 / 审批超时
 * 四类异常点统一投递；场景代码不再自己调通知。
 *
 * 缺失声明的明确默认行为：通知本租户全部管理员；若一个都解析不到，
 * 仍会走外发渠道（tenant 渠道），并写 `notification.undeliverable` 审计，
 * 绝不静默丢弃。
 */

export interface NotifyDeclaration {
  roles?: string[];
  users?: string[];
}

export interface DeclaredNotifyResult {
  source: 'manifest' | 'default';
  eventKey: string;
  recipients: string[];
  missingUsers: string[];
  notificationId: string | null;
  queued: number;
  undeliverable: boolean;
}

interface ResolvedTargets {
  recipients: string[];
  missingUsers: string[];
}

async function resolveTargets(
  tenantId: string,
  declaration: NotifyDeclaration,
): Promise<ResolvedTargets> {
  const roles = declaration.roles ?? [];
  const users = declaration.users ?? [];
  const recipients = new Set<string>();
  const missingUsers: string[] = [];

  if (users.length > 0) {
    const { rows } = await queryDb<{ id: string }>(
      `SELECT id FROM users WHERE tenant_id = $1 AND id = ANY($2::text[])`,
      [tenantId, users],
    );
    const existing = new Set(rows.map((row) => row.id));
    for (const user of users) {
      if (existing.has(user)) recipients.add(user);
      else missingUsers.push(user);
    }
  }

  if (roles.length > 0) {
    const { rows } = await queryDb<{ id: string }>(
      `SELECT id FROM users
        WHERE tenant_id = $1 AND role = ANY($2::text[]) AND status = 'active'`,
      [tenantId, roles],
    );
    for (const row of rows) recipients.add(row.id);
  }

  return { recipients: Array.from(recipients), missingUsers };
}

/** 从已准入的 manifest 里读取通知声明（缺省返回 null） */
export function notifyDeclarationOf(manifest: {
  safe_revert?: { notify?: NotifyDeclaration } | null;
  revert_to_safe?: { notify?: NotifyDeclaration } | null;
} | null | undefined): NotifyDeclaration | null {
  if (!manifest) return null;
  const declaration = manifest.safe_revert ?? manifest.revert_to_safe ?? null;
  return declaration?.notify ?? null;
}

/** 按 scenario_key 读取当前 manifest 的通知声明（死信 / 审批超时等无 pack 上下文时使用） */
export async function loadNotifyDeclarationFromDb(
  scenarioKey: string,
): Promise<NotifyDeclaration | null> {
  const { rows } = await queryDb<{ manifest: Record<string, unknown> }>(
    `SELECT manifest FROM kernel_scenario_versions
      WHERE scenario_key = $1 AND is_current = TRUE
      ORDER BY version DESC LIMIT 1`,
    [scenarioKey],
  );
  const manifest = rows[0]?.manifest as
    | {
        safe_revert?: { notify?: NotifyDeclaration };
        revert_to_safe?: { notify?: NotifyDeclaration };
      }
    | undefined;
  return notifyDeclarationOf(manifest ?? null);
}

export async function deliverDeclaredNotification(input: {
  tenantId: string;
  scenarioKey?: string | null;
  instanceId?: string | null;
  declaration: NotifyDeclaration | null | undefined;
  eventKey: string;
  title: string;
  body?: string | null;
  payload?: Record<string, unknown>;
  resourceType?: string | null;
  resourceId?: string | null;
  actor?: { id: string; role: string } | null;
}): Promise<DeclaredNotifyResult> {
  const declared =
    input.declaration &&
    ((input.declaration.roles?.length ?? 0) > 0 || (input.declaration.users?.length ?? 0) > 0);
  const effective: NotifyDeclaration = declared
    ? (input.declaration as NotifyDeclaration)
    : { roles: ['admin'] };
  const source: 'manifest' | 'default' = declared ? 'manifest' : 'default';

  let resolved = await resolveTargets(input.tenantId, effective);
  // 声明了但一个都解析不到：回落默认管理员，避免异常点无人接收
  if (declared && resolved.recipients.length === 0) {
    const fallback = await resolveTargets(input.tenantId, { roles: ['admin'] });
    resolved = {
      recipients: fallback.recipients,
      missingUsers: resolved.missingUsers,
    };
  }

  const result = await notifyEvent({
    tenantId: input.tenantId,
    eventKey: input.eventKey,
    title: input.title,
    body: input.body ?? undefined,
    payload: {
      ...(input.payload ?? {}),
      notify_source: source,
      notify_recipients: resolved.recipients,
      notify_missing_users: resolved.missingUsers,
    },
    resourceType: input.resourceType ?? null,
    resourceId: input.resourceId ?? null,
    instanceId: input.instanceId ?? null,
    userId: resolved.recipients[0] ?? null,
    userIds: resolved.recipients.slice(1),
  });

  const audit = createAuditApi({
    scenarioKey: input.scenarioKey ?? 'kernel.notify',
    tenantId: input.tenantId,
  });
  const undeliverable = resolved.recipients.length === 0;
  await audit
    .append({
      category: undeliverable ? 'error' : 'decision',
      action: undeliverable ? 'notification.undeliverable' : 'notification.declared',
      actor: input.actor ?? null,
      resourceType: input.resourceType ?? 'kernel_notification',
      resourceId: input.resourceId ?? null,
      instanceId: input.instanceId ?? null,
      result: undeliverable ? 'failure' : 'success',
      payload: {
        event_key: input.eventKey,
        source,
        declaration: effective,
        recipients: resolved.recipients,
        missing_users: resolved.missingUsers,
        queued_channels: result.queued,
        notification_id: result.notificationId,
        reason: undeliverable ? 'no_recipient_resolved' : null,
      },
    })
    .catch(() => undefined);

  return {
    source,
    eventKey: input.eventKey,
    recipients: resolved.recipients,
    missingUsers: resolved.missingUsers,
    notificationId: result.notificationId,
    queued: result.queued,
    undeliverable,
  };
}
