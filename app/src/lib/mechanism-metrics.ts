/**
 * 灰度观测指标（纯函数，便于单测）。
 * 输入为调用记录行，输出按版本/产线的调用量、错误率、P50/P95 延迟，
 * 以及与基准版本的输出均值差 / 超阈值次数。
 */

export interface InvocationMetricRow {
  version?: number | string | null;
  version_id?: string | null;
  line_id?: string | null;
  status?: string | null;
  latency_ms?: number | string | null;
  outputs?: Record<string, unknown> | null;
  error_code?: string | null;
}

export interface VersionStats {
  calls: number;
  successes: number;
  errors: number;
  error_rate: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  p99_latency_ms: number | null;
  /** 该版本/产线的最大延迟，P99 兜底与开区间桶插值使用 */
  latency_max_ms: number | null;
  avg_latency_ms: number | null;
}

export interface LineStats extends VersionStats {
  line_id: string;
}

export interface VersionMetrics extends VersionStats {
  version: number;
  version_id: string | null;
  lines: LineStats[];
}

export interface OutputDeviation {
  output_code: string;
  baseline_mean: number | null;
  current_mean: number | null;
  delta: number | null;
  delta_percent: number | null;
  /** 逐条调用累计的超阈次数（来自 daily 精确列，不再用汇总单元代替） */
  over_threshold_count: number;
  /** 分母：灰度版本产出该输出的调用次数 */
  over_threshold_denominator: number;
  /** 超阈次数 / 分母（0~1） */
  over_threshold_ratio: number | null;
}

export interface GrayMetricsResult {
  gray_version: number | null;
  baseline_version: number | null;
  threshold_percent: number;
  versions: VersionMetrics[];
  outputs: OutputDeviation[];
  sample_size: number;
  /** 逐条超阈计数的口径说明与起始日（早于该日的历史行不计入，避免新旧混算） */
  over_threshold_basis: 'exact_invocation';
  over_threshold_since: string | null;
  /** legacy 行数：011 之前的历史行，无逐条计数，不参与超阈比例 */
  over_threshold_legacy_rows: number;
  /**
   * 过渡口径起始日（011 迁移执行当天）：该日迁移之前的调用未逐条计数，
   * 这些行仍计入分母，但分子可能偏低，接口需向调用方显式暴露。
   */
  over_threshold_transition_date: string | null;
  /** 过渡口径行数（over_threshold_mode='partial'） */
  over_threshold_partial_rows: number;
}

function toNum(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

/** 与 PostgreSQL percentile_cont 一致的线性插值 */
export function percentile(sortedValues: number[], p: number): number | null {
  if (sortedValues.length === 0) return null;
  if (sortedValues.length === 1) return sortedValues[0];
  const rank = (sortedValues.length - 1) * p;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return sortedValues[lower];
  const weight = rank - lower;
  return sortedValues[lower] * (1 - weight) + sortedValues[upper] * weight;
}

// ============ 延迟直方图（与 011 迁移的 backfill CASE 保持一致） ============

/**
 * 桶边界（毫秒）：桶 i 覆盖 [edges[i], edges[i+1])，最后一个桶覆盖 >= 120000。
 *
 * 相比 009 版本：
 *   - 1~2s 由单个 1s 宽桶细化为 250ms 粒度（1000/1250/1500/1750/2000），
 *     这条是 P50 的主要落点，实测把 P50 误差从 ~20% 降到 <3%（见 011 迁移与测试）；
 *   - 10~20s：2s/3s/5s 粒度（旧版只有 [10s,30s) 一个 20s 宽的桶）
 *   - 20~60s：10s/15s 粒度
 *   - 60s 以上：30s 粒度并保留开区间
 * 最坏误差为所在桶宽度（桶内线性插值），10s 以上最大桶宽 30s。
 * 注意：此数组必须与 011 迁移里的 CASE 顺序严格一致，否则历史数据与新写入会落到不同桶。
 */
export const LATENCY_BUCKET_EDGES = [
  0, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 1250, 1500, 1750, 2000,
  5000, 10000, 12000, 15000, 20000, 30000, 45000, 60000, 90000, 120000,
];
export const LATENCY_BUCKET_COUNT = LATENCY_BUCKET_EDGES.length;

export type LatencyBuckets = Record<string, number>;

/** 计算延迟落在哪个桶 */
export function latencyBucketIndex(latencyMs: number): number {
  const value = Number.isFinite(latencyMs) && latencyMs > 0 ? latencyMs : 0;
  for (let i = 1; i < LATENCY_BUCKET_EDGES.length; i += 1) {
    if (value < LATENCY_BUCKET_EDGES[i]) return i - 1;
  }
  return LATENCY_BUCKET_COUNT - 1;
}

/** 单次调用写入桶计数 */
export function addLatencyToBuckets(buckets: LatencyBuckets, latencyMs: number): LatencyBuckets {
  const key = String(latencyBucketIndex(latencyMs));
  buckets[key] = (buckets[key] ?? 0) + 1;
  return buckets;
}

/** 合并多个直方图（用于按版本/产线汇总） */
export function mergeLatencyBuckets(items: Array<LatencyBuckets | null | undefined>): LatencyBuckets {
  const merged: LatencyBuckets = {};
  for (const item of items) {
    if (!item) continue;
    for (const [key, raw] of Object.entries(item)) {
      const count = Number(raw);
      if (!Number.isFinite(count) || count === 0) continue;
      merged[key] = (merged[key] ?? 0) + count;
    }
  }
  return merged;
}

function bucketRange(index: number, maxMs?: number | null): { lower: number; upper: number } {
  const lower = LATENCY_BUCKET_EDGES[index] ?? 0;
  const isLast = index + 1 >= LATENCY_BUCKET_EDGES.length;
  if (isLast) {
    // 开区间：已知 latency_max 时用它作上界，否则退化为下界 + 30000
    const upper = maxMs !== null && maxMs !== undefined && maxMs > lower ? maxMs : lower + 30000;
    return { lower, upper };
  }
  return { lower, upper: LATENCY_BUCKET_EDGES[index + 1] };
}

/**
 * 由直方图估算分位数：假设桶内均匀分布并线性插值。
 * 误差上界为所在桶的宽度；开区间桶若提供 maxMs，则用真实最大值作上界，
 * 避免 >120s 数据被估算到 2 倍下界。
 */
export function percentileFromBuckets(
  buckets: LatencyBuckets | null | undefined,
  p: number,
  maxMs: number | null = null,
): number | null {
  if (!buckets) return null;
  const counts: number[] = [];
  let total = 0;
  for (let i = 0; i < LATENCY_BUCKET_COUNT; i += 1) {
    const count = Number(buckets[String(i)] ?? 0);
    const safe = Number.isFinite(count) && count > 0 ? count : 0;
    counts.push(safe);
    total += safe;
  }
  if (total === 0) return null;
  if (total === 1) {
    for (let i = 0; i < counts.length; i += 1) {
      if (counts[i] > 0) {
        const { lower, upper } = bucketRange(i, maxMs);
        // 单样本时用桶中点更合理；有真实最大值时以它兜底
        const mid = (lower + upper) / 2;
        return Number((maxMs !== null && maxMs > 0 ? Math.min(mid, maxMs) : mid).toFixed(2));
      }
    }
  }
  const rank = (total - 1) * p;
  let cumulative = 0;
  for (let i = 0; i < counts.length; i += 1) {
    const count = counts[i];
    if (count === 0) continue;
    if (rank < cumulative + count) {
      const { lower, upper } = bucketRange(i, maxMs);
      const fraction = (rank - cumulative) / count;
      const estimate = lower + fraction * (upper - lower);
      return Number((maxMs !== null && maxMs > 0 ? Math.min(estimate, maxMs) : estimate).toFixed(2));
    }
    cumulative += count;
  }
  return null;
}

// ============ 汇总表（mechanism_invocation_daily）灰度指标 ============

export interface DailyMetricRow {
  version?: number | string | null;
  version_id?: string | null;
  line_id?: string | null;
  day?: string | Date | null;
  calls?: number | string | null;
  errors?: number | string | null;
  timeouts?: number | string | null;
  latency_sum?: number | string | null;
  latency_max?: number | string | null;
  latency_buckets?: LatencyBuckets | string | null;
  output_sums?: Record<string, unknown> | string | null;
  output_counts?: Record<string, unknown> | string | null;
  /** 逐条调用累计的超阈次数：{ output_code: count } */
  over_threshold_counts?: Record<string, unknown> | string | null;
  /**
   * exact = 逐条口径（正常行）；
   * legacy = 011 之前的历史行，无逐条计数、不参与比例；
   * partial = 011 迁移当天的行，迁移前的调用未逐条计数，计入分母但分子可能偏低。
   */
  over_threshold_mode?: string | null;
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  if (typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function parseBuckets(value: unknown): LatencyBuckets {
  const raw = parseJsonObject(value);
  const out: LatencyBuckets = {};
  for (const [key, val] of Object.entries(raw)) {
    const n = toNum(val);
    if (n !== null && n > 0) out[key] = n;
  }
  return out;
}

/** 汇总行的基础上再聚合：调用量/错误率/P50/P95/P99/均值全部来自 daily 表 */
export function statsFromDailyRows(rows: DailyMetricRow[]): VersionStats {
  let calls = 0;
  let errors = 0;
  let latencySum = 0;
  let latencies = 0;
  let latencyMax: number | null = null;
  const buckets: LatencyBuckets[] = [];
  for (const row of rows) {
    const rowCalls = Math.max(0, toNum(row.calls) ?? 0);
    calls += rowCalls;
    errors += Math.max(0, toNum(row.errors) ?? 0);
    const sum = toNum(row.latency_sum);
    if (sum !== null) latencySum += sum;
    const rowMax = toNum(row.latency_max);
    if (rowMax !== null && rowMax > 0) latencyMax = Math.max(latencyMax ?? 0, rowMax);
    latencies += rowCalls;
    buckets.push(parseBuckets(row.latency_buckets));
  }
  const merged = mergeLatencyBuckets(buckets);
  return {
    calls,
    successes: calls - errors,
    errors,
    error_rate: calls === 0 ? 0 : Number((errors / calls).toFixed(4)),
    p50_latency_ms: percentileFromBuckets(merged, 0.5, latencyMax),
    p95_latency_ms: percentileFromBuckets(merged, 0.95, latencyMax),
    p99_latency_ms: percentileFromBuckets(merged, 0.99, latencyMax),
    latency_max_ms: latencyMax,
    avg_latency_ms: latencies === 0 ? null : Number((latencySum / latencies).toFixed(2)),
  };
}

/** 解析某输出实际生效的绝对误差阈值：输出级优先，否则回落到默认 '*' */
export function resolveOutputThreshold(
  code: string,
  perOutput: Record<string, number | null>,
  defaultThreshold: number | null,
): number | null {
  const own = perOutput[code];
  if (typeof own === 'number' && Number.isFinite(own)) return Math.abs(own);
  if (defaultThreshold !== null && Number.isFinite(defaultThreshold)) return Math.abs(defaultThreshold);
  return null;
}

/**
 * 写入期的逐条超阈计数。
 * - 阈值来自 drift 配置：输出级覆盖默认 '*'，不会重复计数；
 * - 参照值 = 基准（已发布）版本逐输出均值快照；
 * - 同一 (invocation, output) 最多计 1 次。
 */
export function countOverThreshold(
  outputs: Record<string, unknown> | null | undefined,
  referenceMeans: Record<string, number>,
  perOutput: Record<string, number | null>,
  defaultThreshold: number | null,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [code, raw] of Object.entries(outputs ?? {})) {
    const value = Number(raw);
    if (raw === null || raw === undefined || raw === '' || !Number.isFinite(value)) continue;
    const reference = referenceMeans[code];
    if (reference === undefined || !Number.isFinite(reference)) continue;
    const threshold = resolveOutputThreshold(code, perOutput, defaultThreshold);
    if (threshold === null) continue;
    if (Math.abs(value - reference) > threshold) counts[code] = 1;
  }
  return counts;
}

/**
 * 仅依赖 mechanism_invocation_daily 的灰度指标。
 * over_threshold_count 读取 010 迁移新增的逐条累计列 over_threshold_counts，
 * 分母为灰度版本产出该输出的调用次数（over_threshold_denominator）；
 * 010 之前的行标记 legacy、不计入，避免新旧口径混算。
 */
export function computeGrayMetricsFromDaily(
  rows: DailyMetricRow[],
  opts: {
    grayVersion?: number | null;
    baselineVersion?: number | null;
    thresholdPercent?: number;
  } = {},
): GrayMetricsResult {
  const thresholdPercent = Number.isFinite(opts.thresholdPercent) ? Number(opts.thresholdPercent) : 5;
  let overThresholdSince: string | null = null;
  let legacyRowsCount = 0;
  let partialRowsCount = 0;
  let transitionDates: string[] = [];

  const byVersion = new Map<number, DailyMetricRow[]>();
  for (const row of rows) {
    const version = toNum(row.version);
    if (version === null) continue;
    if (!byVersion.has(version)) byVersion.set(version, []);
    byVersion.get(version)!.push(row);
  }

  const versions: VersionMetrics[] = [];
  for (const [version, versionRows] of byVersion) {
    const stats = statsFromDailyRows(versionRows);
    const lineGroups = new Map<string, DailyMetricRow[]>();
    for (const row of versionRows) {
      const lineId = row.line_id;
      if (!lineId) continue;
      if (!lineGroups.has(lineId)) lineGroups.set(lineId, []);
      lineGroups.get(lineId)!.push(row);
    }
    const lines: LineStats[] = Array.from(lineGroups.entries()).map(([lineId, lineRows]) => ({
      line_id: lineId,
      ...statsFromDailyRows(lineRows),
    }));
    versions.push({
      version,
      version_id: versionRows.find((r) => r.version_id)?.version_id ?? null,
      ...stats,
      lines,
    });
  }
  versions.sort((a, b) => b.version - a.version);

  const allVersions = Array.from(byVersion.keys()).sort((a, b) => b - a);
  const grayVersion = opts.grayVersion ?? null;
  const baselineVersion =
    opts.baselineVersion ??
    allVersions.find((v) => (grayVersion === null ? true : v !== grayVersion)) ??
    null;

  const outputs: OutputDeviation[] = [];
  if (
    grayVersion !== null &&
    baselineVersion !== null &&
    grayVersion !== baselineVersion &&
    byVersion.has(grayVersion) &&
    byVersion.has(baselineVersion)
  ) {
    const currentRows = byVersion.get(grayVersion)!;
    const baselineRows = byVersion.get(baselineVersion)!;

    const sumMeans = (items: DailyMetricRow[]): Record<string, number> => {
      const sums: Record<string, number> = {};
      const counts: Record<string, number> = {};
      for (const row of items) {
        const rowSums = parseJsonObject(row.output_sums);
        const rowCounts = parseJsonObject(row.output_counts);
        for (const code of Object.keys(rowSums)) {
          const sum = toNum(rowSums[code]);
          const count = toNum(rowCounts[code]);
          if (sum === null || count === null || count <= 0) continue;
          sums[code] = (sums[code] ?? 0) + sum;
          counts[code] = (counts[code] ?? 0) + count;
        }
      }
      const means: Record<string, number> = {};
      for (const code of Object.keys(sums)) means[code] = sums[code] / counts[code];
      return means;
    };

    const currentMeans = sumMeans(currentRows);
    const baselineMeans = sumMeans(baselineRows);
    // 参与统计的行：exact（正常逐条）+ partial（迁移当天过渡口径）；legacy 直接排除，避免新旧混算
    const modeOf = (r: DailyMetricRow) => String(r.over_threshold_mode ?? 'exact');
    const countedRows = currentRows.filter((r) => {
      const mode = modeOf(r);
      return mode === 'exact' || mode === 'partial';
    });
    const legacyRows = currentRows.filter((r) => modeOf(r) === 'legacy');
    const partialRows = currentRows.filter((r) => modeOf(r) === 'partial');
    const exactOutputCounts: Record<string, number> = {};
    for (const row of countedRows) {
      const counts = parseJsonObject(row.output_counts);
      for (const code of Object.keys(counts)) {
        const n = toNum(counts[code]);
        if (n !== null && n > 0) exactOutputCounts[code] = (exactOutputCounts[code] ?? 0) + n;
      }
    }
    const dayOf = (r: DailyMetricRow): string =>
      r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day ?? '');
    const codes = Array.from(new Set([...Object.keys(currentMeans), ...Object.keys(baselineMeans)]));
    for (const code of codes) {
      const baselineMean = baselineMeans[code] ?? null;
      const currentMean = currentMeans[code] ?? null;
      const delta = baselineMean !== null && currentMean !== null ? currentMean - baselineMean : null;
      const deltaPercent =
        delta !== null && baselineMean !== null && baselineMean !== 0
          ? Number(((delta / baselineMean) * 100).toFixed(4))
          : null;
      let overThresholdCount = 0;
      for (const row of countedRows) {
        const n = toNum(parseJsonObject(row.over_threshold_counts)[code]);
        if (n !== null && n > 0) overThresholdCount += n;
      }
      const denominator = exactOutputCounts[code] ?? 0;
      outputs.push({
        output_code: code,
        baseline_mean: baselineMean,
        current_mean: currentMean,
        delta,
        delta_percent: deltaPercent,
        over_threshold_count: overThresholdCount,
        over_threshold_denominator: denominator,
        over_threshold_ratio: denominator > 0 ? Number((overThresholdCount / denominator).toFixed(4)) : null,
      });
    }
    overThresholdSince = countedRows.map(dayOf).filter((d) => d !== '').sort()[0] ?? null;
    legacyRowsCount = legacyRows.length;
    partialRowsCount = partialRows.length;
    transitionDates = partialRows.map(dayOf).filter((d) => d !== '').sort();
  }

  return {
    gray_version: grayVersion,
    baseline_version: baselineVersion,
    threshold_percent: thresholdPercent,
    versions,
    outputs,
    sample_size: rows.reduce((acc, row) => acc + Math.max(0, toNum(row.calls) ?? 0), 0),
    over_threshold_basis: 'exact_invocation',
    over_threshold_since: overThresholdSince,
    over_threshold_legacy_rows: legacyRowsCount,
    // 迁移当天（以及极端情况下多天）的过渡口径：只暴露日期区间起点
    over_threshold_transition_date: transitionDates[0] ?? null,
    over_threshold_partial_rows: partialRowsCount,
  };
}

function computeStats(rows: InvocationMetricRow[]): VersionStats {
  const calls = rows.length;
  const errors = rows.filter((r) => String(r.status || 'success') !== 'success').length;
  const latencies = rows
    .map((r) => toNum(r.latency_ms))
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  return {
    calls,
    successes: calls - errors,
    errors,
    error_rate: calls === 0 ? 0 : Number((errors / calls).toFixed(4)),
    p50_latency_ms: percentile(latencies, 0.5),
    p95_latency_ms: percentile(latencies, 0.95),
    p99_latency_ms: percentile(latencies, 0.99),
    latency_max_ms: latencies.length === 0 ? null : latencies[latencies.length - 1],
    avg_latency_ms:
      latencies.length === 0
        ? null
        : Number((latencies.reduce((sum, v) => sum + v, 0) / latencies.length).toFixed(2)),
  };
}

function numericOutputs(row: InvocationMetricRow): Record<string, number> {
  const outputs = row.outputs;
  if (!outputs || typeof outputs !== 'object' || Array.isArray(outputs)) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(outputs)) {
    const n = toNum(value);
    if (n !== null) result[key] = n;
  }
  return result;
}

function meanValues(rows: InvocationMetricRow[]): Record<string, number> {
  const sums: Record<string, number> = {};
  const counts: Record<string, number> = {};
  for (const row of rows) {
    for (const [code, value] of Object.entries(numericOutputs(row))) {
      sums[code] = (sums[code] ?? 0) + value;
      counts[code] = (counts[code] ?? 0) + 1;
    }
  }
  const means: Record<string, number> = {};
  for (const code of Object.keys(sums)) means[code] = sums[code] / counts[code];
  return means;
}

export function computeGrayMetrics(
  rows: InvocationMetricRow[],
  opts: {
    grayVersion?: number | null;
    baselineVersion?: number | null;
    thresholdPercent?: number;
  } = {},
): GrayMetricsResult {
  const thresholdPercent = Number.isFinite(opts.thresholdPercent) ? Number(opts.thresholdPercent) : 5;

  const byVersion = new Map<number, InvocationMetricRow[]>();
  for (const row of rows) {
    const version = toNum(row.version);
    if (version === null) continue;
    if (!byVersion.has(version)) byVersion.set(version, []);
    byVersion.get(version)!.push(row);
  }

  const versions: VersionMetrics[] = [];
  for (const [version, versionRows] of byVersion) {
    const stats = computeStats(versionRows);
    const lineGroups = new Map<string, InvocationMetricRow[]>();
    for (const row of versionRows) {
      const lineId = row.line_id;
      if (!lineId) continue;
      if (!lineGroups.has(lineId)) lineGroups.set(lineId, []);
      lineGroups.get(lineId)!.push(row);
    }
    const lines: LineStats[] = Array.from(lineGroups.entries()).map(([lineId, lineRows]) => ({
      line_id: lineId,
      ...computeStats(lineRows),
    }));
    versions.push({
      version,
      version_id: versionRows.find((r) => r.version_id)?.version_id ?? null,
      ...stats,
      lines,
    });
  }
  versions.sort((a, b) => b.version - a.version);

  const allVersions = Array.from(byVersion.keys()).sort((a, b) => b - a);
  const grayVersion = opts.grayVersion ?? null;
  const baselineVersion =
    opts.baselineVersion ??
    allVersions.find((v) => (grayVersion === null ? true : v !== grayVersion)) ??
    null;

  const outputs: OutputDeviation[] = [];
  if (
    grayVersion !== null &&
    baselineVersion !== null &&
    grayVersion !== baselineVersion &&
    byVersion.has(grayVersion) &&
    byVersion.has(baselineVersion)
  ) {
    const currentRows = byVersion.get(grayVersion)!;
    const baselineRows = byVersion.get(baselineVersion)!;
    const currentMeans = meanValues(currentRows);
    const baselineMeans = meanValues(baselineRows);
    const codes = Array.from(new Set([...Object.keys(currentMeans), ...Object.keys(baselineMeans)]));
    for (const code of codes) {
      const baselineMean = baselineMeans[code] ?? null;
      const currentMean = currentMeans[code] ?? null;
      const delta = baselineMean !== null && currentMean !== null ? currentMean - baselineMean : null;
      const deltaPercent =
        delta !== null && baselineMean !== null && baselineMean !== 0
          ? Number(((delta / baselineMean) * 100).toFixed(4))
          : null;
      let overThresholdCount = 0;
      let denominator = 0;
      for (const row of currentRows) {
        const value = numericOutputs(row)[code];
        if (value === undefined) continue;
        denominator += 1;
        if (baselineMean === null) continue;
        const deviation =
          baselineMean === 0
            ? Math.abs(value - baselineMean)
            : Math.abs((value - baselineMean) / baselineMean) * 100;
        if (deviation > thresholdPercent) overThresholdCount += 1;
      }
      outputs.push({
        output_code: code,
        baseline_mean: baselineMean,
        current_mean: currentMean,
        delta,
        delta_percent: deltaPercent,
        over_threshold_count: overThresholdCount,
        over_threshold_denominator: denominator,
        over_threshold_ratio: denominator > 0 ? Number((overThresholdCount / denominator).toFixed(4)) : null,
      });
    }
  }

  return {
    gray_version: grayVersion,
    baseline_version: baselineVersion,
    threshold_percent: thresholdPercent,
    versions,
    outputs,
    sample_size: rows.length,
    over_threshold_basis: 'exact_invocation',
    over_threshold_since: null,
    over_threshold_legacy_rows: 0,
    over_threshold_transition_date: null,
    over_threshold_partial_rows: 0,
  };
}
