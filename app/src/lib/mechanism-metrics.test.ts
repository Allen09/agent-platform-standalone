import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeGrayMetrics,
  computeGrayMetricsFromDaily,
  countOverThreshold,
  latencyBucketIndex,
  mergeLatencyBuckets,
  percentile,
  percentileFromBuckets,
  resolveOutputThreshold,
  statsFromDailyRows,
  type DailyMetricRow,
} from './mechanism-metrics';

test('percentile：与线性插值一致', () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([10], 0.5), 10);
  assert.equal(percentile([10, 20], 0.5), 15);
  assert.equal(percentile([10, 20, 30, 40], 0.95), 38.5);
});

test('灰度指标：调用量/错误率/P50/P95/按产线拆分', () => {
  const rows = [
    { version: 2, version_id: 'v2', line_id: 'line_bf_1', status: 'success', latency_ms: 100, outputs: { y: 1500 } },
    { version: 2, version_id: 'v2', line_id: 'line_bf_1', status: 'failed', latency_ms: 300, outputs: {} },
    { version: 2, version_id: 'v2', line_id: 'line_bof_1', status: 'success', latency_ms: 200, outputs: { y: 1520 } },
    { version: 1, version_id: 'v1', line_id: 'line_bf_1', status: 'success', latency_ms: 120, outputs: { y: 1490 } },
  ];
  const metrics = computeGrayMetrics(rows, { grayVersion: 2, baselineVersion: 1, thresholdPercent: 1 });
  assert.equal(metrics.sample_size, 4);
  assert.equal(metrics.versions.length, 2);

  const v2 = metrics.versions.find((v) => v.version === 2);
  assert.ok(v2);
  assert.equal(v2?.calls, 3);
  assert.equal(v2?.errors, 1);
  assert.equal(v2?.error_rate, Number((1 / 3).toFixed(4)));
  assert.equal(v2?.p50_latency_ms, 200);
  assert.equal(v2?.p95_latency_ms, 290);
  assert.equal(v2?.lines.length, 2);
  assert.equal(v2?.lines.find((l) => l.line_id === 'line_bf_1')?.calls, 2);

  const y = metrics.outputs.find((o) => o.output_code === 'y');
  assert.ok(y);
  assert.equal(y?.baseline_mean, 1490);
  assert.equal(y?.current_mean, 1510);
  assert.equal(y?.delta, 20);
  assert.ok((y?.delta_percent ?? 0) > 1);
  // 1500 与 1490 差 0.67% < 1%；1520 差 2.01% > 1%
  assert.equal(y?.over_threshold_count, 1);
});

test('灰度指标：无灰度版本时只输出版本统计', () => {
  const rows = [
    { version: 1, status: 'success', latency_ms: 50, outputs: { y: 1 } },
    { version: 1, status: 'timeout', latency_ms: 500, outputs: {} },
  ];
  const metrics = computeGrayMetrics(rows, {});
  assert.equal(metrics.gray_version, null);
  assert.equal(metrics.outputs.length, 0);
  assert.equal(metrics.versions[0].calls, 2);
  assert.equal(metrics.versions[0].errors, 1);
  assert.equal(metrics.versions[0].p95_latency_ms, 477.5);
});

// ============ 延迟直方图 / 汇总表 ============

test('直方图：桶边界与延迟落桶一致（011 新边界）', () => {
  assert.equal(latencyBucketIndex(0), 0);
  assert.equal(latencyBucketIndex(0.9), 0);
  assert.equal(latencyBucketIndex(1), 1);
  assert.equal(latencyBucketIndex(4.9), 2);
  assert.equal(latencyBucketIndex(50), 6);
  assert.equal(latencyBucketIndex(100), 7);
  assert.equal(latencyBucketIndex(199), 7);
  assert.equal(latencyBucketIndex(200), 8);
  // 1~2s 细化为 250ms 粒度：1000/1250/1500/1750/2000
  assert.equal(latencyBucketIndex(1000), 10);
  assert.equal(latencyBucketIndex(1249), 10);
  assert.equal(latencyBucketIndex(1250), 11);
  assert.equal(latencyBucketIndex(1499), 11);
  assert.equal(latencyBucketIndex(1500), 12);
  assert.equal(latencyBucketIndex(1999), 13);
  assert.equal(latencyBucketIndex(2000), 14);
  assert.equal(latencyBucketIndex(10000), 16);
  assert.equal(latencyBucketIndex(12000), 17);
  assert.equal(latencyBucketIndex(30001), 20);
  assert.equal(latencyBucketIndex(130000), 24);
});

test('直方图：1000~2000ms 细化后 P50 误差远小于旧版 1s 桶宽', () => {
  // 模拟真实烘焙工况：P50 落在 1.2~1.6s
  const raw = [
    1080, 1120, 1180, 1210, 1240, 1265, 1291, 1320, 1360, 1400,
    1440, 1480, 1520, 1580, 1650, 1720, 1810, 1900, 1980, 2100,
  ];
  const buckets = mergeLatencyBuckets(raw.map((v) => ({ [String(latencyBucketIndex(v))]: 1 })));
  const exactP50 = percentile([...raw].sort((a, b) => a - b), 0.5)!;
  const estP50 = percentileFromBuckets(buckets, 0.5, Math.max(...raw))!;
  const error = Math.abs(estP50 - exactP50);
  // 新版最坏误差 = 所在桶宽 250ms；旧版 [1000,2000) 桶宽 1000ms（实测误差 258ms / 20%）
  assert.ok(error <= 250, `P50 估算 ${estP50} vs 精确 ${exactP50}，误差 ${error}`);
  assert.ok(error / exactP50 < 0.2, `P50 相对误差 ${(error / exactP50 * 100).toFixed(2)}%`);
});

test('直方图：分位数估算误差不超过所在桶宽度', () => {
  // 10 个样本全部落在 [200,500) 桶内，桶宽 300ms
  const raw = Array.from({ length: 10 }, (_, i) => 210 + i * 10);
  const merged = mergeLatencyBuckets(
    raw.map((v) => ({ [String(latencyBucketIndex(v))]: 1 })),
  );
  const sorted = [...raw].sort((a, b) => a - b);
  const rawP50 = percentile(sorted, 0.5);
  const rawP95 = percentile(sorted, 0.95);
  const estP50 = percentileFromBuckets(merged, 0.5);
  const estP95 = percentileFromBuckets(merged, 0.95);
  assert.ok(estP50 !== null && rawP50 !== null);
  assert.ok(estP95 !== null && rawP95 !== null);
  assert.ok(Math.abs(estP50 - rawP50) <= 300, `P50 估算 ${estP50} vs 原始 ${rawP50}`);
  assert.ok(Math.abs(estP95 - rawP95) <= 300, `P95 估算 ${estP95} vs 原始 ${rawP95}`);
});

test('汇总表：与原始 invocation 计算结果对齐', () => {
  const rawRows = [
    { version: 2, version_id: 'v2', line_id: 'line_bf_1', status: 'success', latency_ms: 100, outputs: { y: 1500 } },
    { version: 2, version_id: 'v2', line_id: 'line_bf_1', status: 'failed', latency_ms: 300, outputs: {} },
    { version: 2, version_id: 'v2', line_id: 'line_bof_1', status: 'success', latency_ms: 200, outputs: { y: 1520 } },
    { version: 1, version_id: 'v1', line_id: 'line_bf_1', status: 'success', latency_ms: 120, outputs: { y: 1490 } },
  ];
  const raw = computeGrayMetrics(rawRows, { grayVersion: 2, baselineVersion: 1, thresholdPercent: 1 });

  const dailyRows: DailyMetricRow[] = [
    {
      version: 2,
      version_id: 'v2',
      line_id: 'line_bf_1',
      day: '2026-11-03',
      calls: 2,
      errors: 1,
      latency_sum: 400,
      latency_max: 300,
      latency_buckets: { '7': 1, '8': 1 },
      output_sums: { y: 1500 },
      output_counts: { y: 1 },
      over_threshold_counts: { y: 0 },
      over_threshold_mode: 'exact',
    },
    {
      version: 2,
      version_id: 'v2',
      line_id: 'line_bof_1',
      day: '2026-11-03',
      calls: 1,
      errors: 0,
      latency_sum: 200,
      latency_max: 200,
      latency_buckets: { '8': 1 },
      output_sums: { y: 1520 },
      output_counts: { y: 1 },
      over_threshold_counts: { y: 1 },
      over_threshold_mode: 'exact',
    },
    {
      version: 1,
      version_id: 'v1',
      line_id: 'line_bf_1',
      day: '2026-11-03',
      calls: 1,
      errors: 0,
      latency_sum: 120,
      latency_max: 120,
      latency_buckets: { '7': 1 },
      output_sums: { y: 1490 },
      output_counts: { y: 1 },
      over_threshold_counts: {},
      over_threshold_mode: 'exact',
    },
  ];
  const summary = computeGrayMetricsFromDaily(dailyRows, {
    grayVersion: 2,
    baselineVersion: 1,
    thresholdPercent: 1,
  });

  assert.equal(summary.sample_size, 4);
  assert.equal(summary.versions.length, 2);
  const v2 = summary.versions.find((v) => v.version === 2);
  assert.equal(v2?.calls, 3);
  assert.equal(v2?.errors, 1);
  assert.equal(v2?.error_rate, raw.versions.find((v) => v.version === 2)?.error_rate);
  assert.equal(v2?.avg_latency_ms, 200);
  // P50 完全一致；P95 直方图估算有桶级误差
  assert.equal(v2?.p50_latency_ms, raw.versions.find((v) => v.version === 2)?.p50_latency_ms);
  assert.ok(
    Math.abs((v2?.p95_latency_ms ?? 0) - (raw.versions.find((v) => v.version === 2)?.p95_latency_ms ?? 0)) <= 300,
  );

  const y = summary.outputs.find((o) => o.output_code === 'y');
  assert.equal(y?.baseline_mean, 1490);
  assert.equal(y?.current_mean, 1510);
  assert.equal(y?.delta, 20);
  // 逐条精确累计：仅 1520 这一条超阈
  assert.equal(y?.over_threshold_count, 1);
  assert.equal(y?.over_threshold_denominator, 2);
  assert.equal(y?.over_threshold_ratio, 0.5);
  assert.equal(summary.over_threshold_basis, 'exact_invocation');
  assert.equal(summary.over_threshold_since, '2026-11-03');
  assert.equal(summary.over_threshold_legacy_rows, 0);
});

test('汇总表：P99 用 latency_max 兜底，估算不超出真实最大值', () => {
  // 单样本落在 [200,500) 桶，桶中点 350 超过真实最大值 200 → 被截断
  const single = mergeLatencyBuckets([{ [String(latencyBucketIndex(200))]: 1 }]);
  assert.equal(percentileFromBuckets(single, 0.99, 200), 200);

  const raw = [100, 200, 300];
  const buckets = mergeLatencyBuckets(
    raw.map((v) => ({ [String(latencyBucketIndex(v))]: 1 })),
  );
  const estimate = percentileFromBuckets(buckets, 0.99, 300);
  assert.ok(estimate !== null);
  assert.ok(estimate <= 300);
  // 桶内均匀假设带来的误差不超过所在桶宽（[200,500) 宽 300ms）
  assert.ok(Math.abs(estimate - percentile(raw, 0.99)!) <= 300);
});

test('汇总表：legacy 行不计入超阈次数，起始日只取 exact 行', () => {
  const rows: DailyMetricRow[] = [
    {
      version: 2, version_id: 'v2', line_id: 'l1', day: '2026-11-01', calls: 3, errors: 0,
      output_sums: { y: 1600 }, output_counts: { y: 3 },
      over_threshold_counts: { y: 2 }, over_threshold_mode: 'legacy',
    },
    {
      version: 2, version_id: 'v2', line_id: 'l1', day: '2026-11-03', calls: 2, errors: 0,
      output_sums: { y: 1500 }, output_counts: { y: 2 },
      over_threshold_counts: { y: 1 }, over_threshold_mode: 'exact',
    },
    {
      version: 1, version_id: 'v1', line_id: 'l1', day: '2026-11-03', calls: 2, errors: 0,
      output_sums: { y: 1490 }, output_counts: { y: 2 },
    },
  ];
  const summary = computeGrayMetricsFromDaily(rows, { grayVersion: 2, baselineVersion: 1 });
  const y = summary.outputs.find((o) => o.output_code === 'y');
  assert.equal(y?.over_threshold_count, 1);
  assert.equal(y?.over_threshold_denominator, 2);
  assert.equal(summary.over_threshold_since, '2026-11-03');
  assert.equal(summary.over_threshold_legacy_rows, 1);
});

test('直方图：10~20s 细化后误差不超过桶宽（2s/3s/5s）', () => {
  const raw = Array.from({ length: 10 }, (_, i) => 11000 + i * 90); // 11000..11810
  const buckets = mergeLatencyBuckets(raw.map((v) => ({ [String(latencyBucketIndex(v))]: 1 })));
  const rawP99 = percentile([...raw].sort((a, b) => a - b), 0.99)!;
  const estP99 = percentileFromBuckets(buckets, 0.99, Math.max(...raw))!;
  assert.ok(Math.abs(estP99 - rawP99) <= 3000, `P99 估算 ${estP99} vs 原始 ${rawP99}`);
});

test('逐条超阈：输出级阈值优先，默认 * 兜底，不重复计数', () => {
  // y 有输出级阈值 5；z 无输出级阈值，回落到默认 10；w 无阈值 → 不统计
  assert.equal(resolveOutputThreshold('y', { y: 5 }, 10), 5);
  assert.equal(resolveOutputThreshold('z', { y: 5 }, 10), 10);
  assert.equal(resolveOutputThreshold('w', { y: 5 }, null), null);
  // 负数阈值取绝对值
  assert.equal(resolveOutputThreshold('y', { y: -3 }, 10), 3);

  const outputs = { y: 106, z: 115, w: 130, ignored: 'abc' };
  const reference = { y: 100, z: 100, w: 100 };
  // y 用输出级阈值 5（差 6 → 超）；z/w 回落默认 10（差 15/30 → 超）；ignored 非数值 → 跳过
  assert.deepEqual(countOverThreshold(outputs, reference, { y: 5 }, 10), { y: 1, z: 1, w: 1 });
  // 同一 (invocation, output) 最多计 1 次
  assert.equal(countOverThreshold(outputs, reference, { y: 5 }, 10).y, 1);

  // 未配置默认阈值时，仅输出级阈值生效
  assert.deepEqual(countOverThreshold(outputs, reference, { y: 5 }, null), { y: 1 });
  // 全部在阈值内时返回空对象
  assert.deepEqual(countOverThreshold({ y: 101, z: 105 }, reference, { y: 5 }, 10), {});
  // 无参照值时跳过（无法判断偏差）
  assert.deepEqual(countOverThreshold({ y: 1000 }, {}, { y: 5 }, 10), {});
});

test('逐条超阈：边界值等于阈值不算超阈（与 drift exceed 语义一致）', () => {
  const reference = { y: 100 };
  assert.deepEqual(countOverThreshold({ y: 105 }, reference, { y: 5 }, null), {});
  assert.deepEqual(countOverThreshold({ y: 105.0001 }, reference, { y: 5 }, null), { y: 1 });
});

test('汇总表：过渡口径 partial 行计入分母并暴露迁移日，legacy 仍排除', () => {
  const rows: DailyMetricRow[] = [
    {
      version: 2, version_id: 'v2', line_id: 'l1', day: '2026-11-04', calls: 5, errors: 0,
      output_sums: { y: 7500 }, output_counts: { y: 5 },
      over_threshold_counts: { y: 1 }, over_threshold_mode: 'exact',
    },
    {
      version: 2, version_id: 'v2', line_id: 'l1', day: '2026-11-04', calls: 5, errors: 0,
      output_sums: { y: 7500 }, output_counts: { y: 5 },
      over_threshold_counts: { y: 0 }, over_threshold_mode: 'partial',
    },
    {
      version: 2, version_id: 'v2', line_id: 'l1', day: '2026-11-02', calls: 4, errors: 0,
      output_sums: { y: 6000 }, output_counts: { y: 4 },
      over_threshold_counts: {}, over_threshold_mode: 'legacy',
    },
    {
      version: 1, version_id: 'v1', line_id: 'l1', day: '2026-11-04', calls: 10, errors: 0,
      output_sums: { y: 15000 }, output_counts: { y: 10 },
    },
  ];
  const summary = computeGrayMetricsFromDaily(rows, { grayVersion: 2, baselineVersion: 1 });
  const y = summary.outputs.find((o) => o.output_code === 'y');
  // 分子：exact 1 + partial 0；分母：exact 5 + partial 5（legacy 4 行排除）
  assert.equal(y?.over_threshold_count, 1);
  assert.equal(y?.over_threshold_denominator, 10);
  assert.equal(summary.over_threshold_legacy_rows, 1);
  assert.equal(summary.over_threshold_partial_rows, 1);
  assert.equal(summary.over_threshold_transition_date, '2026-11-04');
});

test('汇总表：空直方图时 P50/P95/P99 为 null，调用量为 0', () => {
  const stats = statsFromDailyRows([{ version: 1, calls: 0, errors: 0 }]);
  assert.equal(stats.calls, 0);
  assert.equal(stats.p50_latency_ms, null);
  assert.equal(stats.p95_latency_ms, null);
  assert.equal(stats.p99_latency_ms, null);
  assert.equal(stats.latency_max_ms, null);
  assert.equal(stats.avg_latency_ms, null);
});
