import { getDbPool } from '@/lib/db';
import type {
  PolicyDecision,
  PolicyOperator,
  PolicyRule,
  Role,
  SafetyLevel,
  ScenarioManifest,
} from '../contracts';
import { KernelError } from '../errors';
import { newId, sha256, stableStringify } from '../util';

/**
 * 策略库（K2 表化）。
 *
 * 与 `policy/index.ts` 的分工：
 *   - index.ts 是「求值侧」：运行期按 key@version 取规则做三态仲裁；
 *   - 本文件是「治理侧」：定义/版本/生效范围的写模型，带变更审计与回滚。
 *
 * 场景包只引用 `policyKey@version`，规则正文放库：
 * 改一条阈值只需要更新这里的规则，不动场景版本，也不用重新发布场景包。
 */

export const POLICY_SCOPES = ['global', 'tenant', 'scenario', 'tool'] as const;
export type PolicyScopeType = (typeof POLICY_SCOPES)[number];

export const POLICY_STATUSES = ['active', 'draft', 'retired'] as const;
export type PolicyStatus = (typeof POLICY_STATUSES)[number];

const KEY_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/;
const OPS: PolicyOperator[] = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains',
  'exists',
  'absent',
];
const SEVERITIES = ['hard', 'soft'] as const;
const DECISIONS: PolicyDecision[] = ['pass', 'reject', 'need_approval'];

export interface PolicyRuleInput {
  field: string;
  op: PolicyOperator;
  value?: unknown;
  severity?: 'hard' | 'soft';
  approver_role?: Role;
  message?: string;
}

interface PolicyDefinitionRow {
  id: string;
  key: string;
  version: number;
  scope_type: PolicyScopeType;
  scope_key: string;
  status: PolicyStatus;
  default_decision: PolicyDecision;
  applies_when: PolicyRule | null;
  safety_level: SafetyLevel;
  approver_role: Role | null;
  description: string | null;
  revision: number;
  checksum: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PolicyRuleRow {
  field: string;
  op: PolicyOperator;
  value: unknown;
  severity: 'hard' | 'soft' | null;
  approver_role: Role | null;
  message: string | null;
}

export interface PolicyDefinition {
  id: string;
  key: string;
  version: number;
  scopeType: PolicyScopeType;
  scopeKey: string;
  status: PolicyStatus;
  defaultDecision: PolicyDecision;
  appliesWhen: PolicyRule | null;
  safetyLevel: SafetyLevel;
  approverRole: Role | null;
  description: string | null;
  revision: number;
  checksum: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  rules: PolicyRule[];
}

/** 变更日志里的快照（回滚的事实源，不含 id/时间等运行时字段） */
interface PolicySnapshot {
  status: PolicyStatus;
  default_decision: PolicyDecision;
  applies_when: PolicyRule | null;
  safety_level: SafetyLevel;
  approver_role: Role | null;
  description: string | null;
  rules: PolicyRule[];
}

const DEF_COLUMNS = `id, key, version, scope_type, scope_key, status, default_decision, applies_when,
  safety_level, approver_role, description, revision, checksum, created_by, created_at, updated_at`;

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function snapshotOf(def: PolicyDefinition): PolicySnapshot {
  return {
    status: def.status,
    default_decision: def.defaultDecision,
    applies_when: def.appliesWhen,
    safety_level: def.safetyLevel,
    approver_role: def.approverRole,
    description: def.description,
    rules: def.rules,
  };
}

function checksumOf(snapshot: PolicySnapshot): string {
  return sha256(stableStringify(snapshot));
}

function validateKey(key: string): void {
  if (!KEY_PATTERN.test(key)) {
    throw new KernelError('POLICY_DEFINITION_INVALID', `策略 key 不合法：${key}`, {
      details: { key, pattern: KEY_PATTERN.source },
    });
  }
}

function validateRules(rules: PolicyRuleInput[]): PolicyRule[] {
  // 允许 0 条规则：闸门类策略可以只声明 applies_when 与默认处置（无规则 = 不拦截）
  if (!Array.isArray(rules)) {
    throw new KernelError('POLICY_DEFINITION_INVALID', 'rules 必须是数组', {
      details: { reason: 'rules_not_array' },
    });
  }
  return rules.map((rule, index) => {
    if (!rule || typeof rule.field !== 'string' || rule.field.trim() === '') {
      throw new KernelError('POLICY_DEFINITION_INVALID', `第 ${index} 条规则缺少 field`, {
        details: { ordinal: index },
      });
    }
    if (!OPS.includes(rule.op)) {
      throw new KernelError('POLICY_DEFINITION_INVALID', `第 ${index} 条规则算子非法：${String(rule.op)}`, {
        details: { ordinal: index, op: rule.op, allowed: OPS },
      });
    }
    if (rule.severity && !SEVERITIES.includes(rule.severity)) {
      throw new KernelError('POLICY_DEFINITION_INVALID', `第 ${index} 条规则 severity 非法：${String(rule.severity)}`, {
        details: { ordinal: index, severity: rule.severity },
      });
    }
    return {
      field: rule.field.trim(),
      op: rule.op,
      value: rule.value,
      severity: rule.severity ?? 'hard',
      approver_role: rule.approver_role,
      message: rule.message,
    };
  });
}

function normalizeScope(
  scopeType: PolicyScopeType | undefined,
  scopeKey: string | undefined,
): { scopeType: PolicyScopeType; scopeKey: string } {
  const type = scopeType ?? 'global';
  if (!POLICY_SCOPES.includes(type)) {
    throw new KernelError('POLICY_DEFINITION_INVALID', `策略生效范围非法：${String(scopeType)}`, {
      details: { scopeType, allowed: POLICY_SCOPES },
    });
  }
  const key = (scopeKey ?? '*').trim() || '*';
  if (type === 'global' && key !== '*') {
    throw new KernelError('POLICY_DEFINITION_INVALID', 'global 作用域的 scope_key 必须为 *', {
      details: { scopeType: type, scopeKey: key },
    });
  }
  if (type !== 'global' && key === '*') {
    throw new KernelError('POLICY_DEFINITION_INVALID', `${type} 作用域必须声明 scope_key`, {
      details: { scopeType: type, scopeKey: key },
    });
  }
  return { scopeType: type, scopeKey: key };
}

async function loadRules(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  policyId: string,
): Promise<PolicyRule[]> {
  const { rows } = await client.query(
    `SELECT field, op, value, severity, approver_role, message
       FROM policy_rules WHERE policy_id = $1 ORDER BY ordinal ASC`,
    [policyId],
  );
  return (rows as PolicyRuleRow[]).map((row) => ({
    field: row.field,
    op: row.op,
    value: row.value,
    severity: row.severity ?? 'hard',
    approver_role: row.approver_role ?? undefined,
    message: row.message ?? undefined,
  }));
}

async function mapDefinition(
  client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }> },
  row: PolicyDefinitionRow,
): Promise<PolicyDefinition> {
  return {
    id: row.id,
    key: row.key,
    version: Number(row.version),
    scopeType: row.scope_type,
    scopeKey: row.scope_key,
    status: row.status,
    defaultDecision: row.default_decision,
    appliesWhen: row.applies_when ?? null,
    safetyLevel: row.safety_level,
    approverRole: row.approver_role ?? null,
    description: row.description ?? null,
    revision: Number(row.revision),
    checksum: row.checksum ?? null,
    createdBy: row.created_by ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    rules: await loadRules(client, row.id),
  };
}

/** 列表：治理面读模型（同样支持按 key/作用域/状态过滤） */
export async function listPolicyDefinitions(filter?: {
  key?: string | null;
  scopeType?: string | null;
  scopeKey?: string | null;
  status?: string | null;
}): Promise<PolicyDefinition[]> {
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT ${DEF_COLUMNS} FROM policy_defs
        WHERE ($1::text IS NULL OR key = $1)
          AND ($2::text IS NULL OR scope_type = $2)
          AND ($3::text IS NULL OR scope_key = $3)
          AND ($4::text IS NULL OR status = $4)
        ORDER BY key ASC, version DESC, scope_type ASC, scope_key ASC`,
      [filter?.key ?? null, filter?.scopeType ?? null, filter?.scopeKey ?? null, filter?.status ?? null],
    );
    const items: PolicyDefinition[] = [];
    for (const row of rows as PolicyDefinitionRow[]) items.push(await mapDefinition(client, row));
    return items;
  } finally {
    client.release();
  }
}

export interface PolicyUpsertInput {
  key: string;
  version: number;
  scopeType?: PolicyScopeType;
  scopeKey?: string;
  status?: PolicyStatus;
  defaultDecision?: PolicyDecision;
  appliesWhen?: PolicyRule | null;
  safetyLevel?: SafetyLevel;
  approverRole?: Role | null;
  description?: string | null;
  rules: PolicyRuleInput[];
}

/**
 * 新增/覆盖一条策略定义（同 key@version@scope 唯一）。
 *
 * 事务内完成：现状快照 → 写定义 → 替换规则 → 变更日志（before/after + 耗时），
 * 任何一步失败整体回滚，不会出现「规则一半新一半旧」。
 */
export async function upsertPolicyDefinition(
  input: PolicyUpsertInput,
  actorId?: string | null,
): Promise<PolicyDefinition> {
  validateKey(input.key);
  if (!Number.isInteger(input.version) || input.version < 1) {
    throw new KernelError('POLICY_DEFINITION_INVALID', `策略版本必须为正整数：${String(input.version)}`, {
      details: { version: input.version },
    });
  }
  const { scopeType, scopeKey } = normalizeScope(input.scopeType, input.scopeKey);
  const rules = validateRules(input.rules);
  const defaultDecision = input.defaultDecision ?? 'reject';
  if (!DECISIONS.includes(defaultDecision)) {
    throw new KernelError('POLICY_DEFINITION_INVALID', `默认处置非法：${String(defaultDecision)}`, {
      details: { defaultDecision, allowed: DECISIONS },
    });
  }
  const status = input.status ?? 'active';
  if (!POLICY_STATUSES.includes(status)) {
    throw new KernelError('POLICY_DEFINITION_INVALID', `策略状态非法：${String(status)}`, {
      details: { status, allowed: POLICY_STATUSES },
    });
  }

  const requestedAt = new Date();
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query(
      `SELECT ${DEF_COLUMNS} FROM policy_defs
        WHERE key = $1 AND version = $2 AND scope_type = $3 AND scope_key = $4
        FOR UPDATE`,
      [input.key, input.version, scopeType, scopeKey],
    );
    const before = existing.rows[0] ? await mapDefinition(client, existing.rows[0] as PolicyDefinitionRow) : null;
    const revision = (before?.revision ?? 0) + 1;
    const id = before?.id ?? newId('pol');

    const nextSnapshot: PolicySnapshot = {
      status,
      default_decision: defaultDecision,
      applies_when: input.appliesWhen ?? null,
      safety_level: input.safetyLevel ?? 'medium',
      approver_role: input.approverRole ?? null,
      description: input.description ?? null,
      rules,
    };
    const checksum = checksumOf(nextSnapshot);

    await client.query(
      `INSERT INTO policy_defs
         (id, key, version, scope_type, scope_key, status, default_decision, applies_when,
          safety_level, approver_role, description, revision, checksum, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,NOW(),NOW())
       ON CONFLICT (key, version, scope_type, scope_key) DO UPDATE
         SET status = EXCLUDED.status,
             default_decision = EXCLUDED.default_decision,
             applies_when = EXCLUDED.applies_when,
             safety_level = EXCLUDED.safety_level,
             approver_role = EXCLUDED.approver_role,
             description = EXCLUDED.description,
             revision = EXCLUDED.revision,
             checksum = EXCLUDED.checksum,
             updated_at = NOW()`,
      [
        id,
        input.key,
        input.version,
        scopeType,
        scopeKey,
        status,
        defaultDecision,
        nextSnapshot.applies_when ? JSON.stringify(nextSnapshot.applies_when) : null,
        nextSnapshot.safety_level,
        nextSnapshot.approver_role,
        nextSnapshot.description,
        revision,
        checksum,
        actorId ?? null,
      ],
    );
    await client.query(`DELETE FROM policy_rules WHERE policy_id = $1`, [id]);
    for (let ordinal = 0; ordinal < rules.length; ordinal += 1) {
      const rule = rules[ordinal];
      await client.query(
        `INSERT INTO policy_rules (id, policy_id, ordinal, field, op, value, severity, approver_role, message)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
        [
          newId('prl'),
          id,
          ordinal,
          rule.field,
          rule.op,
          rule.value === undefined ? null : JSON.stringify(rule.value),
          rule.severity ?? 'hard',
          rule.approver_role ?? null,
          rule.message ?? null,
        ],
      );
    }

    const activatedAt = new Date();
    await client.query(
      `INSERT INTO policy_change_log
         (id, policy_key, version, scope_type, scope_key, action, revision, actor_id,
          before, after, requested_at, activated_at, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13)`,
      [
        newId('pcl'),
        input.key,
        input.version,
        scopeType,
        scopeKey,
        before ? 'update' : 'create',
        revision,
        actorId ?? null,
        before ? JSON.stringify(snapshotOf(before)) : null,
        JSON.stringify(nextSnapshot),
        requestedAt.toISOString(),
        activatedAt.toISOString(),
        activatedAt.getTime() - requestedAt.getTime(),
      ],
    );

    const saved = await client.query(
      `SELECT ${DEF_COLUMNS} FROM policy_defs
        WHERE key = $1 AND version = $2 AND scope_type = $3 AND scope_key = $4`,
      [input.key, input.version, scopeType, scopeKey],
    );
    await client.query('COMMIT');
    return mapDefinition(client, saved.rows[0] as PolicyDefinitionRow);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * 回滚到指定 revision（缺省为上一版）。
 *
 * `policy_change_log.after` 存的是「该次变更生效后的完整快照」，
 * 回滚即把目标 revision 的快照重新写回，并追加一条 rollback 变更记录
 * （revision 继续递增，历史不覆盖，可再回滚）。
 */
export async function rollbackPolicyDefinition(input: {
  key: string;
  version: number;
  scopeType?: PolicyScopeType;
  scopeKey?: string;
  targetRevision?: number | null;
  actorId?: string | null;
}): Promise<PolicyDefinition> {
  validateKey(input.key);
  const { scopeType, scopeKey } = normalizeScope(input.scopeType, input.scopeKey);
  const requestedAt = new Date();
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT ${DEF_COLUMNS} FROM policy_defs
        WHERE key = $1 AND version = $2 AND scope_type = $3 AND scope_key = $4
        FOR UPDATE`,
      [input.key, input.version, scopeType, scopeKey],
    );
    if (!current.rows[0]) {
      throw new KernelError('POLICY_NOT_FOUND', `策略不存在：${input.key}@${input.version}`, {
        details: { key: input.key, version: input.version, scopeType, scopeKey },
      });
    }
    const before = await mapDefinition(client, current.rows[0] as PolicyDefinitionRow);
    const targetRevision = input.targetRevision ?? before.revision - 1;
    if (!Number.isInteger(targetRevision) || targetRevision < 1) {
      throw new KernelError('POLICY_CHANGE_CONFLICT', '没有可回滚的历史版本', {
        details: { key: input.key, version: input.version, currentRevision: before.revision },
      });
    }

    const target = await client.query(
      `SELECT after FROM policy_change_log
        WHERE policy_key = $1 AND version = $2 AND scope_type = $3 AND scope_key = $4 AND revision = $5
        ORDER BY created_at DESC LIMIT 1`,
      [input.key, input.version, scopeType, scopeKey, targetRevision],
    );
    const snapshot = target.rows[0]?.after as PolicySnapshot | undefined;
    if (!snapshot) {
      throw new KernelError('POLICY_CHANGE_CONFLICT', `目标版本不存在：revision ${targetRevision}`, {
        details: { key: input.key, version: input.version, targetRevision },
      });
    }

    const rules = (snapshot.rules ?? []).length > 0 ? validateRules(snapshot.rules ?? []) : [];
    const restored: PolicySnapshot = {
      status: snapshot.status ?? 'active',
      default_decision: snapshot.default_decision ?? 'reject',
      applies_when: snapshot.applies_when ?? null,
      safety_level: snapshot.safety_level ?? 'medium',
      approver_role: snapshot.approver_role ?? null,
      description: snapshot.description ?? null,
      rules,
    };
    const revision = before.revision + 1;
    await client.query(
      `UPDATE policy_defs
          SET status = $5, default_decision = $6, applies_when = $7::jsonb,
              safety_level = $8, approver_role = $9, description = $10,
              revision = $11, checksum = $12, updated_at = NOW()
        WHERE id = $1 AND key = $2 AND version = $3 AND scope_type = $4`,
      [
        before.id,
        input.key,
        input.version,
        scopeType,
        restored.status,
        restored.default_decision,
        restored.applies_when ? JSON.stringify(restored.applies_when) : null,
        restored.safety_level,
        restored.approver_role,
        restored.description,
        revision,
        checksumOf(restored),
      ],
    );
    await client.query(`DELETE FROM policy_rules WHERE policy_id = $1`, [before.id]);
    for (let ordinal = 0; ordinal < rules.length; ordinal += 1) {
      const rule = rules[ordinal];
      await client.query(
        `INSERT INTO policy_rules (id, policy_id, ordinal, field, op, value, severity, approver_role, message)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
        [
          newId('prl'),
          before.id,
          ordinal,
          rule.field,
          rule.op,
          rule.value === undefined ? null : JSON.stringify(rule.value),
          rule.severity ?? 'hard',
          rule.approver_role ?? null,
          rule.message ?? null,
        ],
      );
    }

    const activatedAt = new Date();
    await client.query(
      `INSERT INTO policy_change_log
         (id, policy_key, version, scope_type, scope_key, action, revision, actor_id,
          before, after, requested_at, activated_at, duration_ms)
       VALUES ($1,$2,$3,$4,$5,'rollback',$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12)`,
      [
        newId('pcl'),
        input.key,
        input.version,
        scopeType,
        scopeKey,
        revision,
        input.actorId ?? null,
        JSON.stringify(snapshotOf(before)),
        JSON.stringify({ ...restored, rolled_back_to: targetRevision }),
        requestedAt.toISOString(),
        activatedAt.toISOString(),
        activatedAt.getTime() - requestedAt.getTime(),
      ],
    );

    const saved = await client.query(
      `SELECT ${DEF_COLUMNS} FROM policy_defs
        WHERE key = $1 AND version = $2 AND scope_type = $3 AND scope_key = $4`,
      [input.key, input.version, scopeType, scopeKey],
    );
    await client.query('COMMIT');
    return mapDefinition(client, saved.rows[0] as PolicyDefinitionRow);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface PolicyChangeRecord {
  id: string;
  key: string;
  version: number;
  scopeType: PolicyScopeType;
  scopeKey: string;
  action: 'create' | 'update' | 'rollback' | 'migrate';
  revision: number;
  actorId: string | null;
  before: PolicySnapshot | null;
  after: PolicySnapshot | null;
  requestedAt: string;
  activatedAt: string;
  durationMs: number | null;
}

/**
 * 内联策略平滑迁移：把 manifest 里声明的策略写入库（仅补缺，不覆盖）。
 *
 * 已存在的定义（同一 key@version@global）一律跳过，
 * 因此运维在库里改过的阈值不会在下次启动被场景包覆盖回去。
 * 导入后运行期求值优先读库，场景包仍然只引用 key@version。
 */
export async function importInlinePolicies(
  manifest: ScenarioManifest,
  actorId = 'system:bootstrap',
): Promise<{ imported: number; skipped: number }> {
  const policies = manifest.policies ?? [];
  let imported = 0;
  let skipped = 0;
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    for (const policy of policies) {
      if (!KEY_PATTERN.test(policy.key)) {
        skipped += 1;
        continue;
      }
      // 内联策略允许「无规则」：闸门只靠 applies_when 与默认处置也合法（例如画布默认闸门）
      const rules = (policy.rules ?? []).length > 0 ? validateRules(policy.rules) : [];
      const snapshot: PolicySnapshot = {
        status: 'active',
        default_decision: policy.default ?? 'reject',
        applies_when: policy.applies_when ?? null,
        safety_level: policy.safety_level ?? 'medium',
        approver_role: policy.approver_role ?? null,
        description: `migrated from ${manifest.key}@${manifest.version}`,
        rules,
      };
      const id = newId('pol');
      await client.query('BEGIN');
      try {
        const inserted = await client.query(
          `INSERT INTO policy_defs
             (id, key, version, scope_type, scope_key, status, default_decision, applies_when,
              safety_level, approver_role, description, revision, checksum, created_by)
           VALUES ($1,$2,$3,'global','*',$4,$5,$6::jsonb,$7,$8,$9,1,$10,$11)
           ON CONFLICT (key, version, scope_type, scope_key) DO NOTHING`,
          [
            id,
            policy.key,
            policy.version,
            snapshot.status,
            snapshot.default_decision,
            snapshot.applies_when ? JSON.stringify(snapshot.applies_when) : null,
            snapshot.safety_level,
            snapshot.approver_role,
            snapshot.description,
            checksumOf(snapshot),
            actorId,
          ],
        );
        if (inserted.rowCount === 0) {
          await client.query('ROLLBACK');
          skipped += 1;
          continue;
        }
        for (let ordinal = 0; ordinal < rules.length; ordinal += 1) {
          const rule = rules[ordinal];
          await client.query(
            `INSERT INTO policy_rules (id, policy_id, ordinal, field, op, value, severity, approver_role, message)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9)`,
            [
              newId('prl'),
              id,
              ordinal,
              rule.field,
              rule.op,
              rule.value === undefined ? null : JSON.stringify(rule.value),
              rule.severity ?? 'hard',
              rule.approver_role ?? null,
              rule.message ?? null,
            ],
          );
        }
        await client.query(
          `INSERT INTO policy_change_log
             (id, policy_key, version, scope_type, scope_key, action, revision, actor_id,
              before, after, requested_at, activated_at, duration_ms)
           VALUES ($1,$2,$3,'global','*','migrate',1,$4,NULL,$5::jsonb,NOW(),NOW(),0)`,
          [newId('pcl'), policy.key, policy.version, actorId, JSON.stringify(snapshot)],
        );
        await client.query('COMMIT');
        imported += 1;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      }
    }
    return { imported, skipped };
  } finally {
    client.release();
  }
}

/** 变更历史（审计面与回滚选择器共用） */
export async function listPolicyChanges(filter: {
  key: string;
  version?: number | null;
  scopeType?: string | null;
  scopeKey?: string | null;
  limit?: number;
}): Promise<PolicyChangeRecord[]> {
  const pool = getDbPool();
  const client = await pool.connect();
  try {
    const { rows } = await client.query(
      `SELECT id, policy_key, version, scope_type, scope_key, action, revision, actor_id,
              before, after, requested_at, activated_at, duration_ms
         FROM policy_change_log
        WHERE policy_key = $1 AND ($2::int IS NULL OR version = $2)
          AND ($3::text IS NULL OR scope_type = $3)
          AND ($4::text IS NULL OR scope_key = $4)
        ORDER BY created_at DESC
        LIMIT $5`,
      [
        filter.key,
        filter.version ?? null,
        filter.scopeType ?? null,
        filter.scopeKey ?? null,
        Math.min(Math.max(filter.limit ?? 20, 1), 100),
      ],
    );
    return (
      rows as Array<{
        id: string;
        policy_key: string;
        version: number;
        scope_type: PolicyScopeType;
        scope_key: string;
        action: 'create' | 'update' | 'rollback' | 'migrate';
        revision: number;
        actor_id: string | null;
        before: PolicySnapshot | null;
        after: PolicySnapshot | null;
        requested_at: Date | string;
        activated_at: Date | string;
        duration_ms: number | null;
      }>
    ).map((row) => ({
      id: row.id,
      key: row.policy_key,
      version: Number(row.version),
      scopeType: row.scope_type,
      scopeKey: row.scope_key,
      action: row.action,
      revision: Number(row.revision),
      actorId: row.actor_id,
      before: row.before,
      after: row.after,
      requestedAt: iso(row.requested_at),
      activatedAt: iso(row.activated_at),
      durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    }));
  } finally {
    client.release();
  }
}
