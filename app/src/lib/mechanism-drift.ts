/**
 * 精度漂移监控：实际值 vs 模型输出对照、指标计算、阈值判定、告警落库。
 *
 * - 指标为纯函数，便于单测（computeDriftMetrics / groupDriftMetrics / dailyTrend）；
 * - 数据来源：manual（手工录入）/ invocation（调用回填）/ provider（数据源拉取后回填）；
 * - 评估可手动触发，也可由 scheduler 按 schedule_cron 周期触发（复用进程内 tick，不引入新框架）。
 */
import { randomBytes } from 'crypto';
import { queryDb, toNumber } from '@/lib/db';
import { computeNextRun, validateCron } from '@/lib/cron';
import { addLatencyToBuckets, countOverThreshold, type LatencyBuckets } from './mechanism-metrics';
import { MechanismError } from './mechanism-errors';

export interface DriftThresholds {
  /** 单样本绝对误差阈值，默认 0 */
  error_threshold?: number | null;
  mae_threshold?: number | null;
  bias_threshold?: number | null;
  exceed_ratio_threshold?: number | null;
  min_samples?: number | null;
}

export interface DriftSampleLike {
  output_code: string;
  actual_value: number | string;
  predicted_value: number | string;
  version?: number | null;
  line_id?: string | null;
  observed_at?: string | null;
}

export type DriftStatus = 'insufficient' | 'ok' | 'alert';

export interface DriftMetrics {
  sample_size: number;
  mae: number | null;
  bias_mean: number | null;
  exceed_count: number;
  exceed_ratio: number | null;
  rmse: number | null;
  max_abs_error: number | null;
  status: DriftStatus;
  reasons: string[];
}

export interface DriftGroupResult {
  key: Record<string, string | number | null>;
  metrics: DriftMetrics;
}

function finiteOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** 计算一组样本的漂移指标；无有效样本返回 insufficient */
export function computeDriftMetrics(samples: DriftSampleLike[], thresholds: DriftThresholds = {}): DriftMetrics {
  const errorThreshold = thresholds.error_threshold ?? 0;
  const minSamples = Math.max(0, thresholds.min_samples ?? 1);
  const residuals: number[] = [];
  let exceed = 0;
  for (const s of samples) {
    const actual = finiteOrNull(s.actual_value);
    const predicted = finiteOrNull(s.predicted_value);
    if (actual === null || predicted === null) continue;
    const residual = predicted - actual;
    residuals.push(residual);
    if (Math.abs(residual) > Math.abs(errorThreshold)) exceed += 1;
  }
  const n = residuals.length;
  if (n === 0) {
    return {
      sample_size: 0,
      mae: null,
      bias_mean: null,
      exceed_count: 0,
      exceed_ratio: null,
      rmse: null,
      max_abs_error: null,
      status: 'insufficient',
      reasons: ['无有效对照样本'],
    };
  }
  const mae = residuals.reduce((acc, r) => acc + Math.abs(r), 0) / n;
  const bias = residuals.reduce((acc, r) => acc + r, 0) / n;
  const rmse = Math.sqrt(residuals.reduce((acc, r) => acc + r * r, 0) / n);
  const maxAbs = Math.max(...residuals.map((r) => Math.abs(r)));
  const ratio = exceed / n;
  const reasons: string[] = [];
  const maeThreshold = finiteOrNull(thresholds.mae_threshold);
  const biasThreshold = finiteOrNull(thresholds.bias_threshold);
  const ratioThreshold = finiteOrNull(thresholds.exceed_ratio_threshold);
  if (maeThreshold !== null && mae >= maeThreshold) reasons.push(`MAE ${mae.toFixed(4)} ≥ 阈值 ${maeThreshold}`);
  if (biasThreshold !== null && Math.abs(bias) >= biasThreshold) {
    reasons.push(`偏差均值 ${bias.toFixed(4)} ≥ 阈值 ${biasThreshold}`);
  }
  if (ratioThreshold !== null && ratio >= ratioThreshold) {
    reasons.push(`超阈比例 ${(ratio * 100).toFixed(2)}% ≥ 阈值 ${(ratioThreshold * 100).toFixed(2)}%`);
  }
  const insufficient = n < minSamples;
  const status: DriftStatus = insufficient ? 'insufficient' : reasons.length > 0 ? 'alert' : 'ok';
  return {
    sample_size: n,
    mae,
    bias_mean: bias,
    exceed_count: exceed,
    exceed_ratio: ratio,
    rmse,
    max_abs_error: maxAbs,
    status,
    reasons: insufficient ? [`样本量 ${n} < 最小样本 ${minSamples}`, ...reasons] : reasons,
  };
}

/** 按指定维度分组计算指标 */
export function groupDriftMetrics(
  samples: DriftSampleLike[],
  thresholds: DriftThresholds,
  groupKey: (s: DriftSampleLike) => Record<string, string | number | null>,
): DriftGroupResult[] {
  const buckets = new Map<string, { key: Record<string, string | number | null>; items: DriftSampleLike[] }>();
  for (const s of samples) {
    const key = groupKey(s);
    const id = JSON.stringify(key);
    if (!buckets.has(id)) buckets.set(id, { key, items: [] });
    buckets.get(id)!.items.push(s);
  }
  return Array.from(buckets.values()).map((b) => ({
    key: b.key,
    metrics: computeDriftMetrics(b.items, thresholds),
  }));
}

/** 按天趋势（用于前端曲线） */
export function dailyTrend(samples: DriftSampleLike[], thresholds: DriftThresholds): Array<{
  day: string;
  metrics: DriftMetrics;
}> {
  const groups = groupDriftMetrics(samples, thresholds, (s) => {
    const raw = s.observed_at ? new Date(s.observed_at) : new Date();
    const d = Number.isNaN(raw.getTime()) ? new Date() : raw;
    return { day: d.toISOString().slice(0, 10) };
  });
  return groups
    .map((g) => ({ day: String(g.key.day), metrics: g.metrics }))
    .sort((a, b) => (a.day < b.day ? -1 : 1));
}

// ========== 数据库访问 ==========

function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

export interface DriftConfigInput {
  output_code?: string;
  window_days?: number;
  error_threshold?: number | null;
  mae_threshold?: number | null;
  bias_threshold?: number | null;
  exceed_ratio_threshold?: number | null;
  min_samples?: number | null;
  enabled?: boolean;
  schedule_cron?: string | null;
  timezone?: string | null;
}

export const DEFAULT_DRIFT_CONFIG: Required<Pick<DriftConfigInput, 'output_code' | 'window_days' | 'error_threshold' | 'exceed_ratio_threshold' | 'min_samples' | 'enabled'>> = {
  output_code: '*',
  window_days: 7,
  error_threshold: 1,
  exceed_ratio_threshold: 0.3,
  min_samples: 5,
  enabled: true,
};

function rowToConfig(row: Record<string, unknown>): Record<string, unknown> {
  return {
    ...row,
    window_days: Number(row.window_days ?? 7),
    error_threshold: toNumber(row.error_threshold),
    mae_threshold: toNumber(row.mae_threshold),
    bias_threshold: toNumber(row.bias_threshold),
    exceed_ratio_threshold: toNumber(row.exceed_ratio_threshold),
    min_samples: Number(row.min_samples ?? 1),
    enabled: Boolean(row.enabled),
  };
}

export async function listDriftConfigs(modelId: string): Promise<Array<Record<string, unknown>>> {
  const { rows } = await queryDb(
    'SELECT * FROM mechanism_drift_configs WHERE model_id = $1 ORDER BY output_code',
    [modelId],
  );
  return (rows as Array<Record<string, unknown>>).map(rowToConfig);
}

export async function upsertDriftConfig(
  modelId: string,
  input: DriftConfigInput,
  actor?: string | null,
): Promise<Record<string, unknown>> {
  const outputCode = (input.output_code ?? '*').trim() || '*';
  const windowDays = Math.max(1, Math.min(365, Number(input.window_days ?? 7)));
  const minSamples = Math.max(0, Number(input.min_samples ?? 5));
  const enabled = input.enabled ?? true;
  const timezone = (input.timezone ?? 'UTC').trim() || 'UTC';
  const scheduleCron = (input.schedule_cron ?? '').trim() || null;
  if (scheduleCron) {
    const cronError = validateCron(scheduleCron, timezone);
    if (cronError) throw new MechanismError(`schedule_cron 无效：${cronError}`, 400);
  }
  const nextRunAt = enabled && scheduleCron ? computeNextRun(scheduleCron, timezone) : null;
  const { rows } = await queryDb(
    `INSERT INTO mechanism_drift_configs
       (id, model_id, output_code, window_days, error_threshold, mae_threshold, bias_threshold,
        exceed_ratio_threshold, min_samples, enabled, schedule_cron, timezone, next_run_at, created_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,now())
     ON CONFLICT (model_id, output_code) DO UPDATE SET
       window_days = EXCLUDED.window_days,
       error_threshold = EXCLUDED.error_threshold,
       mae_threshold = EXCLUDED.mae_threshold,
       bias_threshold = EXCLUDED.bias_threshold,
       exceed_ratio_threshold = EXCLUDED.exceed_ratio_threshold,
       min_samples = EXCLUDED.min_samples,
       enabled = EXCLUDED.enabled,
       schedule_cron = EXCLUDED.schedule_cron,
       timezone = EXCLUDED.timezone,
       next_run_at = EXCLUDED.next_run_at,
       updated_at = now()
     RETURNING *`,
    [
      genId('mmdc'),
      modelId,
      outputCode,
      windowDays,
      input.error_threshold ?? null,
      input.mae_threshold ?? null,
      input.bias_threshold ?? null,
      input.exceed_ratio_threshold ?? DEFAULT_DRIFT_CONFIG.exceed_ratio_threshold,
      minSamples,
      enabled,
      scheduleCron,
      timezone,
      nextRunAt,
      actor ?? null,
    ],
  );
  return rowToConfig(rows[0] as Record<string, unknown>);
}

export async function insertDriftSamples(
  modelId: string,
  samples: Array<{
    output_code: string;
    actual_value: number;
    predicted_value: number;
    version?: number | null;
    version_id?: string | null;
    line_id?: string | null;
    invocation_id?: string | null;
    observed_at?: string | null;
    source?: string;
  }>,
  actor?: string | null,
): Promise<Array<Record<string, unknown>>> {
  const inserted: Array<Record<string, unknown>> = [];
  for (const s of samples) {
    const { rows } = await queryDb(
      `INSERT INTO mechanism_precision_samples
         (id, model_id, version_id, version, line_id, output_code, actual_value, predicted_value,
          invocation_id, source, observed_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamptz,$12)
       RETURNING *`,
      [
        genId('mmps'),
        modelId,
        s.version_id ?? null,
        s.version ?? null,
        s.line_id ?? null,
        s.output_code,
        s.actual_value,
        s.predicted_value,
        s.invocation_id ?? null,
        s.source ?? 'manual',
        s.observed_at ?? new Date().toISOString(),
        actor ?? null,
      ],
    );
    inserted.push(rows[0] as Record<string, unknown>);
  }
  return inserted;
}

export async function listDriftSamples(modelId: string, params: {
  output_code?: string;
  version?: number;
  line_id?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
}): Promise<{ list: Array<Record<string, unknown>>; total: number; page: number; page_size: number }> {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 50));
  const where: string[] = ['model_id = $1'];
  const args: unknown[] = [modelId];
  if (params.output_code) {
    args.push(params.output_code);
    where.push(`output_code = $${args.length}`);
  }
  if (params.version !== undefined) {
    args.push(params.version);
    where.push(`version = $${args.length}`);
  }
  if (params.line_id) {
    args.push(params.line_id);
    where.push(`line_id = $${args.length}`);
  }
  if (params.from) {
    args.push(params.from);
    where.push(`observed_at >= $${args.length}::timestamptz`);
  }
  if (params.to) {
    args.push(params.to);
    where.push(`observed_at <= $${args.length}::timestamptz`);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const { rows: countRows } = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM mechanism_precision_samples ${whereSql}`,
    args,
  );
  const total = Number(countRows[0]?.count ?? 0);
  args.push(pageSize, (page - 1) * pageSize);
  const { rows } = await queryDb(
    `SELECT * FROM mechanism_precision_samples ${whereSql}
      ORDER BY observed_at DESC LIMIT $${args.length - 1} OFFSET $${args.length}`,
    args,
  );
  return { list: rows as Array<Record<string, unknown>>, total, page, page_size: pageSize };
}

export async function loadDriftSamples(modelId: string, windowDays: number, outputCode?: string): Promise<DriftSampleLike[]> {
  const args: unknown[] = [modelId, Math.max(1, windowDays)];
  let extra = '';
  if (outputCode && outputCode !== '*') {
    args.push(outputCode);
    extra = ` AND output_code = $${args.length}`;
  }
  const { rows } = await queryDb(
    `SELECT output_code, actual_value, predicted_value, version, line_id, observed_at
       FROM mechanism_precision_samples
      WHERE model_id = $1 AND observed_at >= now() - make_interval(days => $2)${extra}
      ORDER BY observed_at`,
    args,
  );
  return (rows as Array<Record<string, unknown>>).map((r) => ({
    output_code: String(r.output_code),
    actual_value: r.actual_value as string,
    predicted_value: r.predicted_value as string,
    version: r.version === null || r.version === undefined ? null : Number(r.version),
    line_id: (r.line_id as string | null) ?? null,
    observed_at: r.observed_at ? new Date(r.observed_at as string).toISOString() : null,
  }));
}

function thresholdsFromConfig(config: Record<string, unknown> | undefined): DriftThresholds {
  if (!config) return { ...DEFAULT_DRIFT_CONFIG };
  return {
    error_threshold: toNumber(config.error_threshold) ?? DEFAULT_DRIFT_CONFIG.error_threshold,
    mae_threshold: toNumber(config.mae_threshold),
    bias_threshold: toNumber(config.bias_threshold),
    exceed_ratio_threshold: toNumber(config.exceed_ratio_threshold) ?? DEFAULT_DRIFT_CONFIG.exceed_ratio_threshold,
    min_samples: Number(config.min_samples ?? DEFAULT_DRIFT_CONFIG.min_samples),
  };
}

/** 手动触发评估：按输出/版本/产线分组判定，超阈写告警（同窗口去重） */
export async function evaluateDrift(modelId: string, params: {
  window_days?: number;
  output_code?: string;
  persist_alert?: boolean;
} = {}): Promise<Record<string, unknown>> {
  const configs = await listDriftConfigs(modelId);
  const targetConfig = params.output_code
    ? configs.find((c) => c.output_code === params.output_code)
    : configs.find((c) => c.output_code === '*') ?? configs[0];
  const windowDays = Math.max(1, params.window_days ?? Number(targetConfig?.window_days ?? DEFAULT_DRIFT_CONFIG.window_days));
  const thresholds = thresholdsFromConfig(targetConfig);
  const samples = await loadDriftSamples(modelId, windowDays, params.output_code);
  const overallByOutput = groupDriftMetrics(samples, thresholds, (s) => ({ output_code: s.output_code }));
  const byVersion = groupDriftMetrics(samples, thresholds, (s) => ({
    version: s.version ?? null,
    output_code: s.output_code,
  }));
  const byLine = groupDriftMetrics(samples, thresholds, (s) => ({
    line_id: s.line_id ?? null,
    output_code: s.output_code,
  }));
  const trend = dailyTrend(samples, thresholds);

  const alerts: Array<Record<string, unknown>> = [];
  if (params.persist_alert !== false) {
    const windowStart = new Date(Date.now() - windowDays * 86400000).toISOString();
    const windowEnd = new Date().toISOString();
    const candidates = [...overallByOutput, ...byVersion, ...byLine].filter((g) => g.metrics.status === 'alert');
    for (const g of candidates) {
      const outputCode = String(g.key.output_code ?? params.output_code ?? '*');
      const version = g.key.version === undefined ? null : Number(g.key.version);
      const lineId = g.key.line_id === undefined ? null : (g.key.line_id as string | null);
      const dedupe = await queryDb(
        `SELECT id FROM mechanism_drift_alerts
          WHERE model_id = $1 AND output_code = $2
            AND version IS NOT DISTINCT FROM $3
            AND line_id IS NOT DISTINCT FROM $4
            AND created_at >= $5::timestamptz
          LIMIT 1`,
        [modelId, outputCode, version, lineId, windowStart],
      );
      if (dedupe.rows.length > 0) continue;
      const { rows } = await queryDb(
        `INSERT INTO mechanism_drift_alerts
           (id, model_id, version, line_id, output_code, window_start, window_end, sample_size,
            mae, bias_mean, exceed_ratio, error_threshold, mae_threshold, bias_threshold, exceed_threshold,
            triggered_reason, status, detail)
         VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,$8,$9,$10,$11,$12,$13,$14,$15,$16,'open',$17::jsonb)
         RETURNING *`,
        [
          genId('mmda'),
          modelId,
          version,
          lineId,
          outputCode,
          windowStart,
          windowEnd,
          g.metrics.sample_size,
          g.metrics.mae,
          g.metrics.bias_mean,
          g.metrics.exceed_ratio,
          thresholds.error_threshold ?? null,
          thresholds.mae_threshold ?? null,
          thresholds.bias_threshold ?? null,
          thresholds.exceed_ratio_threshold ?? null,
          g.metrics.reasons.join('；'),
          JSON.stringify({ scope: g.key, metrics: g.metrics }),
        ],
      );
      alerts.push(rows[0] as Record<string, unknown>);
    }
  }

  return {
    model_id: modelId,
    window_days: windowDays,
    thresholds,
    sample_size: samples.length,
    overall: overallByOutput,
    by_version: byVersion,
    by_line: byLine,
    trend,
    alerts,
  };
}

export async function listDriftAlerts(modelId: string, params: {
  status?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<{ list: Array<Record<string, unknown>>; total: number }> {
  const page = Math.max(1, params.page ?? 1);
  const pageSize = Math.min(200, Math.max(1, params.pageSize ?? 20));
  const where = ['model_id = $1'];
  const args: unknown[] = [modelId];
  if (params.status) {
    args.push(params.status);
    where.push(`status = $${args.length}`);
  }
  const { rows: countRows } = await queryDb<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM mechanism_drift_alerts WHERE ${where.join(' AND ')}`,
    args,
  );
  args.push(pageSize, (page - 1) * pageSize);
  const { rows } = await queryDb(
    `SELECT * FROM mechanism_drift_alerts WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC LIMIT $${args.length - 1} OFFSET $${args.length}`,
    args,
  );
  return { list: rows as Array<Record<string, unknown>>, total: Number(countRows[0]?.count ?? 0) };
}

export async function ackDriftAlert(modelId: string, alertId: string, actor: string): Promise<Record<string, unknown> | null> {
  const { rows } = await queryDb(
    `UPDATE mechanism_drift_alerts SET status = 'ack', ack_by = $3, ack_at = now()
      WHERE id = $1 AND model_id = $2 RETURNING *`,
    [alertId, modelId, actor],
  );
  return (rows[0] as Record<string, unknown>) ?? null;
}

/** 调用回填：用 invocation 的输出作为预测值，实际值由调用方提供 */
export async function captureFromInvocation(
  modelId: string,
  invocationId: string,
  actualValues: Record<string, number>,
  source = 'invocation',
  actor?: string | null,
): Promise<Array<Record<string, unknown>>> {
  const { rows } = await queryDb(
    'SELECT * FROM mechanism_model_invocations WHERE id = $1 AND model_id = $2',
    [invocationId, modelId],
  );
  const inv = rows[0] as Record<string, unknown> | undefined;
  if (!inv) throw new Error('调用记录不存在');
  const outputs = (inv.outputs && typeof inv.outputs === 'object' ? inv.outputs : {}) as Record<string, unknown>;
  const samples: Array<{
    output_code: string;
    actual_value: number;
    predicted_value: number;
    version?: number | null;
    version_id?: string | null;
    line_id?: string | null;
    invocation_id?: string | null;
    observed_at?: string | null;
    source?: string;
  }> = [];
  for (const [code, actual] of Object.entries(actualValues)) {
    const actualNum = Number(actual);
    if (!Number.isFinite(actualNum)) throw new Error(`实际值 ${code} 不是有效数字`);
    if (!Object.prototype.hasOwnProperty.call(outputs, code)) {
      throw new Error(`调用输出中不存在变量 ${code}`);
    }
    const predicted = Number(outputs[code]);
    if (!Number.isFinite(predicted)) throw new Error(`调用输出 ${code} 不是数值，无法计算漂移`);
    samples.push({
      output_code: code,
      actual_value: actualNum,
      predicted_value: predicted,
      version: inv.version === null || inv.version === undefined ? null : Number(inv.version),
      version_id: (inv.version_id as string | null) ?? null,
      line_id: (inv.line_id as string | null) ?? null,
      invocation_id: invocationId,
      observed_at: inv.created_at ? new Date(inv.created_at as string).toISOString() : null,
      source,
    });
  }
  if (samples.length === 0) throw new Error('未提供任何实际值');
  return insertDriftSamples(modelId, samples, actor);
}

export interface InvocationThresholdSnapshot {
  /** 基准（已发布）版本号；调用版本与之相同时不做超阈计数（没有比较意义） */
  publishedVersion: number | null;
  defaultThreshold: number | null;
  perOutput: Record<string, number | null>;
  referenceMeans: Record<string, number>;
}

const THRESHOLD_CACHE_MS = 60_000;
const thresholdCache = new Map<string, { at: number; value: InvocationThresholdSnapshot }>();

const EMPTY_THRESHOLD_SNAPSHOT: InvocationThresholdSnapshot = {
  publishedVersion: null,
  defaultThreshold: null,
  perOutput: {},
  referenceMeans: {},
};

/**
 * 写入期逐条超阈所需的阈值/参照值快照。
 * - 阈值：drift 配置中的绝对误差阈值（输出级覆盖默认 '*'，避免重复计数）
 * - 参照值：已发布基准版本最近 window_days 的逐输出均值
 * - 进程内 60s 缓存，避免每次调用都查库；跨实例各自缓存，误差窗口可接受
 */
export async function getInvocationThresholdSnapshot(modelId: string): Promise<InvocationThresholdSnapshot> {
  const cached = thresholdCache.get(modelId);
  if (cached && Date.now() - cached.at < THRESHOLD_CACHE_MS) return cached.value;

  let value: InvocationThresholdSnapshot = EMPTY_THRESHOLD_SNAPSHOT;
  try {
    const { rows } = await queryDb(
      `SELECT output_code, error_threshold, window_days, enabled
         FROM mechanism_drift_configs WHERE model_id = $1`,
      [modelId],
    );
    const configs = rows as Array<{
      output_code: string;
      error_threshold: unknown;
      window_days: unknown;
      enabled: unknown;
    }>;
    const enabled = configs.filter((r) => Boolean(r.enabled));
    const defaultRow = enabled.find((r) => r.output_code === '*');
    const defaultThreshold = defaultRow ? toNumber(defaultRow.error_threshold) : null;
    const perOutput: Record<string, number | null> = {};
    for (const r of enabled) {
      if (r.output_code !== '*') perOutput[r.output_code] = toNumber(r.error_threshold);
    }
    const hasAny = defaultThreshold !== null || Object.values(perOutput).some((v) => v !== null);
    if (!hasAny) {
      thresholdCache.set(modelId, { at: Date.now(), value });
      return value;
    }

    const { rows: modelRows } = await queryDb(
      'SELECT published_version FROM mechanism_models WHERE id = $1',
      [modelId],
    );
    const publishedVersion = toNumber((modelRows[0] as Record<string, unknown> | undefined)?.published_version);
    if (publishedVersion === null) {
      thresholdCache.set(modelId, { at: Date.now(), value });
      return value;
    }

    const days = Math.max(1, Math.min(365, Number(defaultRow?.window_days ?? 7) || 7));
    const { rows: dailyRows } = await queryDb(
      `SELECT d.output_sums, d.output_counts
         FROM mechanism_invocation_daily d
         JOIN mechanism_model_versions v ON v.id = d.version_id
        WHERE d.model_id = $1 AND v.version = $2
          AND d.day >= CURRENT_DATE - make_interval(days => $3)`,
      [modelId, publishedVersion, days],
    );
    const sums: Record<string, number> = {};
    const counts: Record<string, number> = {};
    for (const row of dailyRows as Array<Record<string, unknown>>) {
      let s: unknown = row.output_sums;
      let c: unknown = row.output_counts;
      if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = {}; } }
      if (typeof c === 'string') { try { c = JSON.parse(c); } catch { c = {}; } }
      for (const [code, raw] of Object.entries((s ?? {}) as Record<string, unknown>)) {
        const n = toNumber(raw);
        if (n !== null) sums[code] = (sums[code] ?? 0) + n;
      }
      for (const [code, raw] of Object.entries((c ?? {}) as Record<string, unknown>)) {
        const n = toNumber(raw);
        if (n !== null && n > 0) counts[code] = (counts[code] ?? 0) + n;
      }
    }
    const referenceMeans: Record<string, number> = {};
    for (const code of Object.keys(sums)) {
      if ((counts[code] ?? 0) > 0) referenceMeans[code] = sums[code] / counts[code];
    }
    value = { publishedVersion, defaultThreshold, perOutput, referenceMeans };
  } catch (e) {
    console.warn('[mechanism-drift] 超阈快照读取失败：', e instanceof Error ? e.message : String(e));
    return EMPTY_THRESHOLD_SNAPSHOT;
  }
  thresholdCache.set(modelId, { at: Date.now(), value });
  return value;
}

/** 计算本次调用的逐条超阈计数（供 bumpInvocationDaily 使用） */
export async function computeInvocationOverThreshold(
  modelId: string,
  version: number,
  outputs: Record<string, unknown> | null | undefined,
): Promise<Record<string, number>> {
  try {
    const snap = await getInvocationThresholdSnapshot(modelId);
    if (snap.publishedVersion !== null && snap.publishedVersion === version) return {};
    return countOverThreshold(outputs, snap.referenceMeans, snap.perOutput, snap.defaultThreshold);
  } catch {
    return {};
  }
}

/** 按天/版本/产线增量写入调用量汇总（供灰度大数据量查询） */
export async function bumpInvocationDaily(input: {
  modelId: string;
  versionId: string;
  lineId?: string | null;
  latencyMs: number;
  success: boolean;
  timeout: boolean;
  outputs?: Record<string, unknown> | null;
  /** 逐条超阈计数：{ output_code: 0|1 } */
  overThresholdCounts?: Record<string, number> | null;
}): Promise<void> {
  const buckets: LatencyBuckets = {};
  addLatencyToBuckets(buckets, input.latencyMs);
  const outputSums: Record<string, number> = {};
  const outputCounts: Record<string, number> = {};
  for (const [code, raw] of Object.entries(input.outputs ?? {})) {
    const value = Number(raw);
    if (raw === null || raw === undefined || raw === '' || !Number.isFinite(value)) continue;
    outputSums[code] = value;
    outputCounts[code] = 1;
  }
  const overThresholdCounts: Record<string, number> = {};
  for (const [code, raw] of Object.entries(input.overThresholdCounts ?? {})) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    overThresholdCounts[code] = n;
  }
  try {
    await queryDb(
      `INSERT INTO mechanism_invocation_daily
         (day, model_id, version_id, line_id, calls, errors, timeouts, latency_sum, latency_max,
          latency_buckets, output_sums, output_counts, over_threshold_counts, updated_at)
       VALUES (CURRENT_DATE,$1,$2,$3,1,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,now())
       ON CONFLICT (day, model_id, version_id, line_id) DO UPDATE SET
         calls = mechanism_invocation_daily.calls + 1,
         errors = mechanism_invocation_daily.errors + EXCLUDED.errors,
         timeouts = mechanism_invocation_daily.timeouts + EXCLUDED.timeouts,
         latency_sum = mechanism_invocation_daily.latency_sum + EXCLUDED.latency_sum,
         latency_max = GREATEST(mechanism_invocation_daily.latency_max, EXCLUDED.latency_max),
         -- 注意：空对象合并时 jsonb_object_agg 返回 NULL，必须 COALESCE 回 '{}'（列为 NOT NULL）
         latency_buckets = COALESCE((
           SELECT jsonb_object_agg(key, total)
           FROM (
             SELECT key, SUM(value::numeric) AS total
             FROM (
               SELECT key, value FROM jsonb_each_text(mechanism_invocation_daily.latency_buckets)
               UNION ALL
               SELECT key, value FROM jsonb_each_text(EXCLUDED.latency_buckets)
             ) merged
             GROUP BY key
           ) agg
         ), '{}'::jsonb),
         output_sums = COALESCE((
           SELECT jsonb_object_agg(key, total)
           FROM (
             SELECT key, SUM(value::numeric) AS total
             FROM (
               SELECT key, value FROM jsonb_each_text(mechanism_invocation_daily.output_sums)
               UNION ALL
               SELECT key, value FROM jsonb_each_text(EXCLUDED.output_sums)
             ) merged
             GROUP BY key
           ) agg
         ), '{}'::jsonb),
         output_counts = COALESCE((
           SELECT jsonb_object_agg(key, total)
           FROM (
             SELECT key, SUM(value::numeric) AS total
             FROM (
               SELECT key, value FROM jsonb_each_text(mechanism_invocation_daily.output_counts)
               UNION ALL
               SELECT key, value FROM jsonb_each_text(EXCLUDED.output_counts)
             ) merged
             GROUP BY key
           ) agg
         ), '{}'::jsonb),
         over_threshold_counts = COALESCE((
           SELECT jsonb_object_agg(key, total)
           FROM (
             SELECT key, SUM(value::numeric) AS total
             FROM (
               SELECT key, value FROM jsonb_each_text(mechanism_invocation_daily.over_threshold_counts)
               UNION ALL
               SELECT key, value FROM jsonb_each_text(EXCLUDED.over_threshold_counts)
             ) merged
             GROUP BY key
           ) agg
         ), '{}'::jsonb),
         -- 已有行一旦发生过逐条累计，即视为精确口径（011 之前的历史行由迁移标记为 legacy）；
         -- 迁移当天的行由 011 标记为 partial（迁移前调用未逐条计数），后续写入不能把它洗成 exact，
         -- 否则接口会误以为当天口径完整。
         over_threshold_mode = CASE
           WHEN mechanism_invocation_daily.over_threshold_mode = 'partial' THEN 'partial'
           ELSE 'exact'
         END,
         updated_at = now()`,
      [
        input.modelId,
        input.versionId,
        input.lineId ?? '',
        input.success ? 0 : 1,
        input.timeout ? 1 : 0,
        Math.max(0, input.latencyMs),
        Math.max(0, input.latencyMs),
        JSON.stringify(buckets),
        JSON.stringify(outputSums),
        JSON.stringify(outputCounts),
        JSON.stringify(overThresholdCounts),
      ],
    );
  } catch (e) {
    console.warn('[mechanism-drift] 调用量汇总写入失败：', e instanceof Error ? e.message : String(e));
  }
}

export async function getUsageSummary(modelId: string, params: {
  days?: number;
  group_by?: 'day' | 'version' | 'line';
} = {}): Promise<Record<string, unknown>> {
  const days = Math.max(1, Math.min(365, params.days ?? 30));
  const groupBy = params.group_by ?? 'day';
  const key = groupBy === 'version' ? 'version_id' : groupBy === 'line' ? 'line_id' : 'day';
  const { rows } = await queryDb(
    `SELECT ${key} AS bucket, SUM(calls)::bigint AS calls, SUM(errors)::bigint AS errors,
            SUM(timeouts)::bigint AS timeouts, SUM(latency_sum)::bigint AS latency_sum,
            MAX(latency_max) AS latency_max
       FROM mechanism_invocation_daily
      WHERE model_id = $1 AND day >= CURRENT_DATE - make_interval(days => $2)
      GROUP BY ${key} ORDER BY bucket`,
    [modelId, days],
  );
  return {
    group_by: groupBy,
    days,
    buckets: (rows as Array<Record<string, unknown>>).map((r) => {
      const calls = Number(r.calls ?? 0);
      return {
        bucket: r.bucket instanceof Date ? r.bucket.toISOString().slice(0, 10) : r.bucket,
        calls,
        errors: Number(r.errors ?? 0),
        timeouts: Number(r.timeouts ?? 0),
        error_rate: calls > 0 ? Number(r.errors ?? 0) / calls : 0,
        avg_latency_ms: calls > 0 ? Number(r.latency_sum ?? 0) / calls : 0,
        max_latency_ms: Number(r.latency_max ?? 0),
      };
    }),
  };
}
