/**
 * 灰度分流（纯函数，便于单测）。
 *
 * 支持的维度：
 *   - line（产线）：配置 line_ids 为 100% 白名单，line_percent 为按产线哈希的百分比；
 *   - tenant（租户）：tenant_ids 白名单，tenant_percent 百分比；
 *   - user（用户）：user_ids 白名单，user_percent 百分比；
 *   - tag（请求特征，如批次号/工况标签）：tag_key + tag_values 白名单，tag_percent 百分比。
 *
 * 组合与优先级（结果等价于并集，命中任一维度即走灰度版本，不叠加权重）：
 *   1) 白名单（100%）：tenant → user → line → tag 依次短路，`rule` 记录第一条命中；
 *   2) 百分比：tenant → user → line → tag 依次判断，任一命中即灰度；
 *      未提供对应上下文值的维度自动跳过（例如没有批次号就不参与 tag 维度）。
 *
 * 兼容性：旧的 `{ enabled, percent, line_ids }` 配置会被归一化，
 * `percent` 回落到 line_percent，且哈希键沿用 `${modelId}:${lineId}`，
 * 因此既有配置命中的产线集合保持不变。
 */

export type GrayDimension = 'tenant' | 'user' | 'line' | 'tag';
export type GrayHitRule = GrayDimension | 'percent' | `${GrayDimension}_percent`;

export interface GrayRequestContext {
  lineId?: string | null;
  tenantId?: string | null;
  userId?: string | null;
  /** 请求特征键值，如 { batch_no: 'B2026-1104-01', condition: 'high_temp' } */
  tags?: Record<string, unknown> | null;
}

export interface NormalizedGrayConfig {
  enabled: boolean;
  /** 兼容字段：未显式配置 line_percent 时作为产线百分比 */
  percent: number;
  lineIds: string[];
  linePercent: number;
  tenantIds: string[];
  tenantPercent: number;
  userIds: string[];
  userPercent: number;
  tagKey: string | null;
  tagValues: string[];
  tagPercent: number;
}

export interface GrayMatchResult {
  hit: boolean;
  /** 命中的维度（可能多个），用于排查为什么走了灰度 */
  via: GrayHitRule[];
  /** 第一条命中规则的可读描述 */
  rule: string | null;
}

/** FNV-1a + murmur3 finalizer：对仅尾部不同的 key 也能均匀分流，返回 0~99 */
export function hashPercent(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 2246822507);
  h ^= h >>> 13;
  h = Math.imul(h, 3266489909);
  h ^= h >>> 16;
  return (h >>> 0) % 100;
}

function toPercent(value: unknown, fallback = 0): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, n));
}

function toStringList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const out: string[] = [];
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

/** 把 DB 里的 gray_config（历史格式）归一化成统一结构 */
export function normalizeGrayConfig(raw: Record<string, unknown> | null | undefined): NormalizedGrayConfig {
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const percent = toPercent(cfg.percent, 0);
  const linePercent = cfg.line_percent === undefined || cfg.line_percent === null
    ? percent
    : toPercent(cfg.line_percent, 0);
  const tagKeyRaw = cfg.tag_key ?? cfg.tag_key_name ?? null;
  const tagKey = tagKeyRaw === null || tagKeyRaw === undefined || String(tagKeyRaw).trim() === ''
    ? null
    : String(tagKeyRaw).trim();
  return {
    enabled: Number(cfg.enabled ?? 0) === 1,
    percent,
    lineIds: toStringList(cfg.line_ids ?? cfg.lineIds),
    linePercent,
    tenantIds: toStringList(cfg.tenant_ids ?? cfg.tenantIds),
    tenantPercent: toPercent(cfg.tenant_percent ?? cfg.tenantPercent, 0),
    userIds: toStringList(cfg.user_ids ?? cfg.userIds),
    userPercent: toPercent(cfg.user_percent ?? cfg.userPercent, 0),
    tagKey,
    tagValues: toStringList(cfg.tag_values ?? cfg.tagValues),
    tagPercent: toPercent(cfg.tag_percent ?? cfg.tagPercent, 0),
  };
}

/** 归一化结构 → 落库 jsonb（enabled 用 1/0，保持既有读取逻辑兼容） */
export function serializeGrayConfig(config: NormalizedGrayConfig): Record<string, unknown> {
  return {
    enabled: config.enabled ? 1 : 0,
    percent: config.percent,
    line_ids: config.lineIds,
    line_percent: config.linePercent,
    tenant_ids: config.tenantIds,
    tenant_percent: config.tenantPercent,
    user_ids: config.userIds,
    user_percent: config.userPercent,
    tag_key: config.tagKey,
    tag_values: config.tagValues,
    tag_percent: config.tagPercent,
  };
}

function readTagValue(tags: Record<string, unknown> | null | undefined, key: string | null): string | null {
  if (!tags || !key) return null;
  const value = tags[key];
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s === '' ? null : s;
}

/** 判断一次调用是否命中灰度版本 */
export function matchGrayConfig(
  config: NormalizedGrayConfig,
  ctx: GrayRequestContext,
  modelId: string,
): GrayMatchResult {
  if (!config.enabled) return { hit: false, via: [], rule: null };
  const lineId = ctx.lineId ? String(ctx.lineId) : null;
  const tenantId = ctx.tenantId ? String(ctx.tenantId) : null;
  const userId = ctx.userId ? String(ctx.userId) : null;
  const tagValue = readTagValue(ctx.tags, config.tagKey);
  const via: GrayHitRule[] = [];

  // 1) 白名单（100%）优先：任一命中即灰度
  if (tenantId && config.tenantIds.includes(tenantId)) {
    via.push('tenant');
    return { hit: true, via, rule: `tenant_whitelist:tenant=${tenantId}` };
  }
  if (userId && config.userIds.includes(userId)) {
    via.push('user');
    return { hit: true, via, rule: `user_whitelist:user=${userId}` };
  }
  if (lineId && config.lineIds.includes(lineId)) {
    via.push('line');
    return { hit: true, via, rule: `line_whitelist:line=${lineId}` };
  }
  if (tagValue && config.tagValues.includes(tagValue)) {
    via.push('tag');
    return { hit: true, via, rule: `tag_whitelist:${config.tagKey}=${tagValue}` };
  }

  // 2) 百分比：按维度并集，任一命中即灰度（未提供上下文值的维度跳过）
  let percentHit = false;
  if (tenantId && config.tenantPercent > 0) {
    const bucket = hashPercent(`${modelId}:tenant:${tenantId}`);
    if (bucket < config.tenantPercent) {
      via.push('tenant_percent');
      percentHit = true;
    }
  }
  if (userId && config.userPercent > 0) {
    const bucket = hashPercent(`${modelId}:user:${userId}`);
    if (bucket < config.userPercent) {
      via.push('user_percent');
      percentHit = true;
    }
  }
  if (lineId && config.linePercent > 0) {
    // 沿用旧哈希键，保证既有灰度产线集合不变
    const bucket = hashPercent(`${modelId}:${lineId}`);
    if (bucket < config.linePercent) {
      via.push('percent');
      percentHit = true;
    }
  }
  if (tagValue && config.tagPercent > 0) {
    const bucket = hashPercent(`${modelId}:tag:${config.tagKey}:${tagValue}`);
    if (bucket < config.tagPercent) {
      via.push('tag_percent');
      percentHit = true;
    }
  }
  if (percentHit) return { hit: true, via, rule: via.join(',') };
  return { hit: false, via: [], rule: null };
}
