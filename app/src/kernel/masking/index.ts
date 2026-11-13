import { queryDb } from '@/lib/db';
import { createAuditApi } from '../audit';
import { KernelError } from '../errors';

/**
 * 查询 / 导出脱敏（租户级配置 + 代码内置默认规则）。
 *
 * 设计要点：
 *   - 规则按「字段名」匹配，递归应用在响应对象上，新增接口只要走 `maskResponse` 就不会漏；
 *   - 租户可覆盖内置默认值（包括 enabled=false 关闭某条内置规则）；
 *   - 每次真正掩码了字段都写一条 `masking.applied` 审计，谁在什么时候看了脱敏数据可追溯。
 */
export type MaskType = 'phone' | 'id_card' | 'email' | 'account' | 'name';

export const MASK_TYPES: MaskType[] = ['phone', 'id_card', 'email', 'account', 'name'];

/** 内置默认规则：字段名统一小写匹配，避免 same field 出现大小写两套 */
export const DEFAULT_MASKING_RULES: Record<string, MaskType> = {
  phone: 'phone',
  mobile: 'phone',
  phone_number: 'phone',
  tel: 'phone',
  id_card: 'id_card',
  id_number: 'id_card',
  identity_card: 'id_card',
  identity_number: 'id_card',
  email: 'email',
  email_address: 'email',
  account: 'account',
  account_no: 'account',
  account_number: 'account',
  bank_account: 'account',
  card_no: 'account',
  real_name: 'name',
};

export interface MaskingRule {
  field_key: string;
  mask_type: MaskType;
  enabled: boolean;
  source: 'default' | 'tenant';
  updated_by?: string | null;
  updated_at?: Date | string | null;
}

interface RuleRow {
  field_key: string;
  mask_type: MaskType;
  enabled: boolean;
  updated_by: string | null;
  updated_at: Date | string;
}

export async function listMaskingRules(tenantId: string): Promise<MaskingRule[]> {
  const { rows } = await queryDb<RuleRow>(
    `SELECT field_key, mask_type, enabled, updated_by, updated_at
     FROM kernel_masking_rules WHERE tenant_id = $1 ORDER BY field_key ASC`,
    [tenantId],
  );
  const overrides = new Map(rows.map((row) => [row.field_key, row]));
  const result = new Map<string, MaskingRule>();
  for (const [fieldKey, maskType] of Object.entries(DEFAULT_MASKING_RULES)) {
    const override = overrides.get(fieldKey);
    result.set(fieldKey, {
      field_key: fieldKey,
      mask_type: override?.mask_type ?? maskType,
      enabled: override?.enabled ?? true,
      source: override ? 'tenant' : 'default',
      updated_by: override?.updated_by ?? null,
      updated_at: override?.updated_at ?? null,
    });
  }
  for (const row of rows) {
    if (result.has(row.field_key)) continue;
    result.set(row.field_key, {
      field_key: row.field_key,
      mask_type: row.mask_type,
      enabled: row.enabled,
      source: 'tenant',
      updated_by: row.updated_by,
      updated_at: row.updated_at,
    });
  }
  return Array.from(result.values()).sort((a, b) => a.field_key.localeCompare(b.field_key));
}

export async function setMaskingRule(input: {
  tenantId: string;
  fieldKey: string;
  maskType: MaskType;
  enabled: boolean;
  actorId: string;
}): Promise<MaskingRule> {
  const fieldKey = input.fieldKey.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(fieldKey)) {
    throw new KernelError('MANIFEST_INVALID', 'field_key 必须是合法的字段名（小写/数字/下划线）');
  }
  if (!MASK_TYPES.includes(input.maskType)) {
    throw new KernelError('MANIFEST_INVALID', `不支持的脱敏类型：${input.maskType}`);
  }
  const { rows } = await queryDb<RuleRow>(
    `INSERT INTO kernel_masking_rules
       (tenant_id, field_key, mask_type, enabled, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,NOW())
     ON CONFLICT (tenant_id, field_key) DO UPDATE
       SET mask_type = EXCLUDED.mask_type, enabled = EXCLUDED.enabled,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()
     RETURNING field_key, mask_type, enabled, updated_by, updated_at`,
    [input.tenantId, fieldKey, input.maskType, input.enabled, input.actorId],
  );
  const row = rows[0];
  return {
    field_key: row.field_key,
    mask_type: row.mask_type,
    enabled: row.enabled,
    source: 'tenant',
    updated_by: row.updated_by,
    updated_at: row.updated_at,
  };
}

function maskPhone(value: string): string {
  const digits = value.replace(/\s+/g, '');
  if (digits.length <= 4) return '****';
  if (digits.length < 8) return `${digits.slice(0, 1)}****`;
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

function maskIdCard(value: string): string {
  const text = value.trim();
  if (text.length <= 6) return '******';
  if (text.length < 12) return `${text.slice(0, 2)}********`;
  return `${text.slice(0, 6)}********${text.slice(-4)}`;
}

function maskEmail(value: string): string {
  const at = value.indexOf('@');
  if (at <= 0) return '***';
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (!domain) return '***';
  return `${local.slice(0, 1)}***@${domain}`;
}

function maskAccount(value: string): string {
  const text = value.trim();
  if (text.length <= 4) return '****';
  return `${text.slice(0, 2)}****${text.slice(-2)}`;
}

function maskName(value: string): string {
  const text = value.trim();
  if (text.length <= 1) return '*';
  return `${text.slice(0, 1)}${'*'.repeat(Math.min(text.length - 1, 3))}`;
}

export function maskValue(type: MaskType, value: unknown): unknown {
  if (typeof value !== 'string' && typeof value !== 'number') return value;
  const text = String(value);
  if (!text) return text;
  switch (type) {
    case 'phone':
      return maskPhone(text);
    case 'id_card':
      return maskIdCard(text);
    case 'email':
      return maskEmail(text);
    case 'account':
      return maskAccount(text);
    case 'name':
      return maskName(text);
    default:
      return text;
  }
}

export interface MaskedResult<T> {
  value: T;
  fields: string[];
}

/**
 * 递归脱敏：命中字段名即按规则掩码，返回被掩码的字段名集合（用于审计）。
 * 只处理普通对象/数组，不进入 Date / Buffer，避免破坏序列化。
 */
export function maskDeep<T>(input: T, rules: MaskingRule[]): MaskedResult<T> {
  const byKey = new Map(
    rules.filter((rule) => rule.enabled).map((rule) => [rule.field_key.toLowerCase(), rule.mask_type]),
  );
  const fields = new Set<string>();
  if (byKey.size === 0) return { value: input, fields: [] };

  const walk = (value: unknown, depth: number): unknown => {
    if (depth > 12 || value === null || value === undefined) return value;
    if (Array.isArray(value)) return value.map((item) => walk(item, depth + 1));
    if (value instanceof Date) return value;
    if (typeof value !== 'object') return value;

    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(obj)) {
      const maskType = byKey.get(key.toLowerCase());
      if (maskType && (typeof raw === 'string' || typeof raw === 'number')) {
        fields.add(key);
        out[key] = maskValue(maskType, raw);
        continue;
      }
      out[key] = walk(raw, depth + 1);
    }
    return out;
  };

  return { value: walk(input, 0) as T, fields: Array.from(fields).sort() };
}

/**
 * 响应脱敏统一入口：查询与导出都必须经过它。
 *
 * 没有命中任何字段时不会写审计，避免把普通查询变成审计噪音。
 */
export async function maskResponse<T>(input: {
  tenantId: string;
  data: T;
  endpoint: string;
  actor: { id: string; role: string };
  scenarioKey?: string;
}): Promise<T> {
  const rules = await listMaskingRules(input.tenantId);
  const { value, fields } = maskDeep(input.data, rules);
  if (fields.length === 0) return value;

  try {
    await createAuditApi({
      scenarioKey: input.scenarioKey ?? 'kernel.masking',
      tenantId: input.tenantId,
    }).append({
      category: 'decision',
      action: 'masking.applied',
      actor: { id: input.actor.id, role: input.actor.role },
      resourceType: 'kernel_response',
      resourceId: input.endpoint,
      payload: { endpoint: input.endpoint, fields, count: fields.length },
    });
  } catch (err) {
    // 审计失败不回滚响应，但必须在进程日志里留痕
    console.warn(
      '[kernel/masking] audit failed:',
      err instanceof Error ? err.message : String(err),
    );
  }
  return value;
}
