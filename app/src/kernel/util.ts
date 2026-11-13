import crypto from 'node:crypto';

/** 内核统一 id：前缀 + 22 位 base64url（可读、可排序性不依赖时间） */
export function newId(prefix: string): string {
  const raw = crypto.randomBytes(16).toString('base64url');
  return `${prefix}_${raw.slice(0, 22)}`;
}

/** 稳定的 JSON 序列化：对象键排序，供哈希与缓存键使用 */
export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function toIso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date().toISOString();
}

/**
 * 极简 semver 区间解析：支持 `>=x.y.z <a.b.c`、`^x.y.z`、`~x.y.z`、精确版本。
 * 只用于 manifest.kernel_api 的准入校验，不追求完整 semver 规范。
 */
export function satisfiesKernelApi(range: string, version: string): boolean {
  const current = parseVersion(version);
  if (!current) return false;
  const text = range.trim();
  if (!text) return false;

  if (text.startsWith('^')) {
    const base = parseVersion(text.slice(1));
    if (!base) return false;
    return compareVersion(current, base) >= 0 && current.major === base.major;
  }
  if (text.startsWith('~')) {
    const base = parseVersion(text.slice(1));
    if (!base) return false;
    return (
      compareVersion(current, base) >= 0 &&
      current.major === base.major &&
      current.minor === base.minor
    );
  }

  const parts = text.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  for (const part of parts) {
    const m = part.match(/^(>=|<=|>|<|=)?\s*(\d+\.\d+\.\d+)$/);
    if (!m) return false;
    const target = parseVersion(m[2]);
    if (!target) return false;
    const cmp = compareVersion(current, target);
    switch (m[1] ?? '=') {
      case '>=':
        if (cmp < 0) return false;
        break;
      case '<=':
        if (cmp > 0) return false;
        break;
      case '>':
        if (cmp <= 0) return false;
        break;
      case '<':
        if (cmp >= 0) return false;
        break;
      default:
        if (cmp !== 0) return false;
    }
  }
  return true;
}

interface Version {
  major: number;
  minor: number;
  patch: number;
}

function parseVersion(text: string): Version | null {
  const m = text.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

function compareVersion(a: Version, b: Version): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/** 按字段路径取值，支持 `a.b.c`；数组不展开 */
export function pickField(input: Record<string, unknown>, field: string): unknown {
  let cur: unknown = input;
  for (const part of field.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}
