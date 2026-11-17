/**
 * 量纲与单位工具：仅做纯计算，无 IO。
 *
 * 设计：
 * - 量纲用规范签名表示（基础单位指数排序拼接，如 `kg^1*m^2*s^-2`；无量纲为 `1`）。
 * - 单位解析支持复合表达式：`t/h`、`kg/m3`、`J/(kg*K)`、`m3/h`、`%` 等。
 * - 换算仅在线性单位间进行；复合单位不允许带偏移量（如 ℃）。
 */
import { FormulaError } from './errors';

export interface UnitInfo {
  /** 量纲签名 */
  dim: string;
  /** 相对规范单位的倍率 */
  factor: number;
  /** 相对规范单位的偏移（仅温度单位使用） */
  offset: number;
}

type BaseUnit = { dim: string; factor: number; offset?: number };

// 基础/常用单位表（键需小写；保留常见写法）
const BASE_UNITS: Record<string, BaseUnit> = {
  // 质量
  kg: { dim: 'kg^1', factor: 1 },
  g: { dim: 'kg^1', factor: 0.001 },
  mg: { dim: 'kg^1', factor: 1e-6 },
  t: { dim: 'kg^1', factor: 1000 },
  ton: { dim: 'kg^1', factor: 1000 },

  // 长度
  m: { dim: 'm^1', factor: 1 },
  mm: { dim: 'm^1', factor: 0.001 },
  cm: { dim: 'm^1', factor: 0.01 },
  km: { dim: 'm^1', factor: 1000 },

  // 时间
  s: { dim: 's^1', factor: 1 },
  min: { dim: 's^1', factor: 60 },
  h: { dim: 's^1', factor: 3600 },

  // 温度（offset 相对 K）
  k: { dim: 'K^1', factor: 1, offset: 0 },
  '℃': { dim: 'K^1', factor: 1, offset: 273.15 },
  '°c': { dim: 'K^1', factor: 1, offset: 273.15 },

  // 压力（Pa）
  pa: { dim: 'kg^1*m^-1*s^-2', factor: 1 },
  kpa: { dim: 'kg^1*m^-1*s^-2', factor: 1000 },
  mpa: { dim: 'kg^1*m^-1*s^-2', factor: 1e6 },

  // 能量（J）
  j: { dim: 'kg^1*m^2*s^-2', factor: 1 },
  kj: { dim: 'kg^1*m^2*s^-2', factor: 1000 },
  mj: { dim: 'kg^1*m^2*s^-2', factor: 1e6 },
  kwh: { dim: 'kg^1*m^2*s^-2', factor: 3.6e6 },

  // 功率（W）
  w: { dim: 'kg^1*m^2*s^-3', factor: 1 },
  kw: { dim: 'kg^1*m^2*s^-3', factor: 1000 },
  mw: { dim: 'kg^1*m^2*s^-3', factor: 1e6 },

  // 体积
  m3: { dim: 'm^3', factor: 1 },
  'm³': { dim: 'm^3', factor: 1 },
  l: { dim: 'm^3', factor: 0.001 },
  ml: { dim: 'm^3', factor: 1e-6 },

  // 速度 / 流量
  'm/s': { dim: 'm^1*s^-1', factor: 1 },
  'm3/h': { dim: 'm^3*s^-1', factor: 1 / 3600 },
  'm3/s': { dim: 'm^3*s^-1', factor: 1 },
  'l/min': { dim: 'm^3*s^-1', factor: 0.001 / 60 },

  // 比例
  '%': { dim: '1', factor: 0.01 },
  '1': { dim: '1', factor: 1 },

  // 常用组合
  'kg/t': { dim: '1', factor: 1 },
  'kwh/t': { dim: 'kg^1*m^2*s^-2*kg^-1', factor: 3.6e6 },
  'j/(kg*k)': { dim: 'm^2*s^-2*K^-1', factor: 1 },
  'w/(m*k)': { dim: 'kg^1*m^1*s^-3*K^-1', factor: 1 },
};

// 业务量纲名 → 规范签名
const DIMENSION_NAMES: Record<string, string> = {
  dimensionless: '1',
  ratio: '1',
  fraction: '1',
  mass: 'kg^1',
  length: 'm^1',
  time: 's^1',
  temperature: 'K^1',
  pressure: 'kg^1*m^-1*s^-2',
  force: 'kg^1*m^1*s^-2',
  energy: 'kg^1*m^2*s^-2',
  power: 'kg^1*m^2*s^-3',
  mass_flow: 'kg^1*s^-1',
  volume_flow: 'm^3*s^-1',
  velocity: 'm^1*s^-1',
  area: 'm^2',
  volume: 'm^3',
  density: 'kg^1*m^-3',
  specific_heat: 'm^2*s^-2*K^-1',
  thermal_conductivity: 'kg^1*m^1*s^-3*K^-1',
};

export function normalizeDimKey(key: string): string {
  return key.trim().toLowerCase().replace(/·/g, '*');
}

export function dimToMap(dim: string): Record<string, number> {
  if (!dim || dim === '1') return {};
  const map: Record<string, number> = {};
  for (const part of dim.split('*')) {
    const [base, expStr] = part.split('^');
    if (!base) continue;
    const exp = expStr === undefined ? 1 : Number(expStr);
    if (!Number.isFinite(exp)) throw new FormulaError('UNIT_MISMATCH', `非法量纲指数：${part}`);
    if (exp === 0) continue;
    map[base] = (map[base] ?? 0) + exp;
  }
  return map;
}

export function mapToDim(map: Record<string, number>): string {
  const keys = Object.keys(map)
    .filter((k) => Math.abs(map[k]) > 1e-12)
    .sort();
  if (keys.length === 0) return '1';
  return keys.map((k) => `${k}^${formatExp(map[k])}`).join('*');
}

function formatExp(n: number): string {
  const rounded = Math.round(n * 1e9) / 1e9;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

export function mulDim(a: string, b: string): string {
  const map = dimToMap(a);
  for (const [k, v] of Object.entries(dimToMap(b))) map[k] = (map[k] ?? 0) + v;
  return mapToDim(map);
}

export function divDim(a: string, b: string): string {
  const map = dimToMap(a);
  for (const [k, v] of Object.entries(dimToMap(b))) map[k] = (map[k] ?? 0) - v;
  return mapToDim(map);
}

export function powDim(a: string, exponent: number): string {
  if (!Number.isFinite(exponent) || !Number.isInteger(exponent)) {
    throw new FormulaError('UNIT_MISMATCH', '量纲幂运算仅支持整数指数');
  }
  const map = dimToMap(a);
  for (const k of Object.keys(map)) map[k] *= exponent;
  return mapToDim(map);
}

/** 解析业务量纲名（temperature / mass_flow ...），未知返回 null */
export function dimensionFromName(name?: string | null): string | null {
  if (!name) return null;
  const key = normalizeDimKey(name);
  return DIMENSION_NAMES[key] ?? null;
}

/** 解析单位表达式为量纲 + 换算信息；无法识别返回 null */
export function parseUnitExpr(input?: string | null): UnitInfo | null {
  if (!input) return null;
  const text = input.trim();
  if (!text) return null;
  if (text === '1' || text.toLowerCase() === 'unitless' || text === '-') {
    return { dim: '1', factor: 1, offset: 0 };
  }

  // 优先整体匹配已知单位（支持 t/h、J/(kg·K) 等整体键）
  const direct = BASE_UNITS[normalizeDimKey(text)];
  if (direct) {
    return { dim: direct.dim, factor: direct.factor, offset: direct.offset ?? 0 };
  }

  const tokens = tokenizeUnit(text);
  let pos = 0;
  let sawOffset = false;

  function atom(): { dim: string; factor: number } {
    const t = tokens[pos];
    if (t === undefined) throw new FormulaError('UNIT_MISMATCH', `单位表达式不完整：${text}`);
    if (t === '(') {
      pos++;
      const inner = multiply();
      if (tokens[pos] !== ')') throw new FormulaError('UNIT_MISMATCH', `单位表达式缺少右括号：${text}`);
      pos++;
      return inner;
    }
    if (t === ')') throw new FormulaError('UNIT_MISMATCH', `单位表达式存在多余右括号：${text}`);
    const unit = BASE_UNITS[normalizeDimKey(t)];
    if (!unit) throw new FormulaError('UNIT_MISMATCH', `未知单位：${t}`);
    pos++;
    if (unit.offset) sawOffset = true;
    let result = { dim: unit.dim, factor: unit.factor };
    // 支持 kg^2 / m^2 形式
    if (tokens[pos] === '^') {
      pos++;
      const expToken = tokens[pos];
      const exp = Number(expToken);
      if (!Number.isFinite(exp) || expToken === undefined) {
        throw new FormulaError('UNIT_MISMATCH', `非法指数：${text}`);
      }
      pos++;
      result = { dim: powDim(result.dim, exp), factor: Math.pow(result.factor, exp) };
    }
    return result;
  }

  function multiply(): { dim: string; factor: number } {
    let left = atom();
    while (pos < tokens.length) {
      const op = tokens[pos];
      if (op !== '*' && op !== '/') break;
      pos++;
      const right = atom();
      if (op === '/') {
        left = { dim: divDim(left.dim, right.dim), factor: left.factor / right.factor };
      } else {
        left = { dim: mulDim(left.dim, right.dim), factor: left.factor * right.factor };
      }
    }
    return left;
  }

  const res = multiply();
  if (pos !== tokens.length) throw new FormulaError('UNIT_MISMATCH', `单位表达式无法解析：${text}`);
  return { dim: res.dim, factor: res.factor, offset: sawOffset ? Number.NaN : 0 };
}

function tokenizeUnit(text: string): string[] {
  const normalized = text.replace(/·/g, '*').replace(/\s+/g, '');
  const tokens: string[] = [];
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '*' || ch === '/' || ch === '(' || ch === ')' || ch === '^') {
      tokens.push(ch);
      i++;
      continue;
    }
    let j = i;
    while (j < normalized.length && !'*/()^'.includes(normalized[j])) j++;
    tokens.push(normalized.slice(i, j));
    i = j;
  }
  return tokens;
}

/** 业务量纲名或单位 → 规范签名；无法识别返回 null */
export function dimensionOf(unitOrDimension?: string | null): string | null {
  const byName = dimensionFromName(unitOrDimension);
  if (byName) return byName;
  const unit = parseUnitExpr(unitOrDimension);
  return unit ? unit.dim : null;
}

/** 单位换算；不兼容返回 null（不抛出） */
export function convertValue(value: number, fromUnit?: string | null, toUnit?: string | null): number | null {
  if (!fromUnit || !toUnit) return value;
  if (fromUnit === toUnit) return value;
  let from: UnitInfo | null;
  let to: UnitInfo | null;
  try {
    from = parseUnitExpr(fromUnit);
    to = parseUnitExpr(toUnit);
  } catch {
    return null;
  }
  if (!from || !to || from.dim !== to.dim) return null;
  if (Number.isNaN(from.offset) || Number.isNaN(to.offset)) return null;
  const canonical = (value + from.offset) * from.factor;
  return canonical / to.factor - to.offset;
}

/** 两单位/量纲是否兼容 */
export function unitsCompatible(a?: string | null, b?: string | null): boolean {
  const da = dimensionOf(a);
  const db = dimensionOf(b);
  if (!da || !db) return true; // 未声明视为未知，交给上层决定
  return da === db;
}
