import test from 'node:test';
import assert from 'node:assert/strict';
import { computeDriftMetrics, dailyTrend, groupDriftMetrics } from './mechanism-drift';

test('computeDriftMetrics：0 样本返回 insufficient', () => {
  const m = computeDriftMetrics([], { error_threshold: 1, min_samples: 5 });
  assert.equal(m.sample_size, 0);
  assert.equal(m.mae, null);
  assert.equal(m.bias_mean, null);
  assert.equal(m.exceed_ratio, null);
  assert.equal(m.status, 'insufficient');
  assert.ok(m.reasons[0].includes('无有效对照样本'));
});

test('computeDriftMetrics：MAE / 偏差均值 / RMSE / 超阈比例', () => {
  const samples = [
    { output_code: 'y', actual_value: 100, predicted_value: 102, version: 1, line_id: 'L1' },
    { output_code: 'y', actual_value: 200, predicted_value: 198, version: 1, line_id: 'L1' },
    { output_code: 'y', actual_value: 300, predicted_value: 305, version: 1, line_id: 'L1' },
  ];
  const m = computeDriftMetrics(samples, { error_threshold: 3, min_samples: 3 });
  // residuals: +2, -2, +5 → MAE=3, bias=5/3, RMSE=sqrt((4+4+25)/3)
  assert.equal(m.sample_size, 3);
  assert.equal(m.mae, 3);
  assert.ok(Math.abs((m.bias_mean ?? 0) - 5 / 3) < 1e-9);
  assert.ok(Math.abs((m.rmse ?? 0) - Math.sqrt(33 / 3)) < 1e-9);
  assert.equal(m.exceed_count, 1);
  assert.ok(Math.abs((m.exceed_ratio ?? 0) - 1 / 3) < 1e-9);
  assert.equal(m.max_abs_error, 5);
  assert.equal(m.status, 'ok');
});

test('computeDriftMetrics：全部超阈 → 比例 1，按阈值告警', () => {
  const samples = [
    { output_code: 'y', actual_value: 10, predicted_value: 20 },
    { output_code: 'y', actual_value: 20, predicted_value: 31 },
  ];
  const m = computeDriftMetrics(samples, {
    error_threshold: 1,
    exceed_ratio_threshold: 1,
    min_samples: 1,
  });
  assert.equal(m.exceed_count, 2);
  assert.equal(m.exceed_ratio, 1);
  assert.equal(m.status, 'alert');
  assert.ok(m.reasons.some((r) => r.includes('超阈比例')));
});

test('computeDriftMetrics：阈值边界（>= 触发，abs(bias) 判负偏差）', () => {
  // residual 均为 -2 → MAE=2, bias=-2
  const samples = [
    { output_code: 'y', actual_value: 10, predicted_value: 8 },
    { output_code: 'y', actual_value: 20, predicted_value: 18 },
  ];
  const atBoundary = computeDriftMetrics(samples, {
    error_threshold: 5,
    mae_threshold: 2,
    bias_threshold: 2,
    min_samples: 1,
  });
  assert.equal(atBoundary.mae, 2);
  assert.equal(atBoundary.bias_mean, -2);
  assert.equal(atBoundary.status, 'alert');
  assert.ok(atBoundary.reasons.some((r) => r.includes('MAE')));
  assert.ok(atBoundary.reasons.some((r) => r.includes('偏差均值')));

  const justBelow = computeDriftMetrics(samples, {
    error_threshold: 5,
    mae_threshold: 2.0001,
    bias_threshold: 2.0001,
    min_samples: 1,
  });
  assert.equal(justBelow.status, 'ok');
  assert.deepEqual(justBelow.reasons, []);
});

test('computeDriftMetrics：null 阈值视为未配置，不触发告警', () => {
  const samples = [{ output_code: 'y', actual_value: 10, predicted_value: 12 }];
  const m = computeDriftMetrics(samples, {
    error_threshold: 10,
    mae_threshold: null,
    bias_threshold: null,
    exceed_ratio_threshold: null,
    min_samples: 1,
  });
  assert.equal(m.status, 'ok');
  assert.deepEqual(m.reasons, []);
});

test('computeDriftMetrics：样本量不足 → insufficient（仍保留指标）', () => {
  const samples = [{ output_code: 'y', actual_value: 10, predicted_value: 12 }];
  const m = computeDriftMetrics(samples, { error_threshold: 1, min_samples: 5 });
  assert.equal(m.sample_size, 1);
  assert.equal(m.status, 'insufficient');
  assert.equal(m.mae, 2);
  assert.ok(m.reasons.some((r) => r.includes('最小样本')));
});

test('computeDriftMetrics：非数字样本被跳过；全非法等价 0 样本', () => {
  const m = computeDriftMetrics(
    [
      { output_code: 'y', actual_value: 'NaN', predicted_value: 1 },
      { output_code: 'y', actual_value: 1, predicted_value: 'abc' },
    ],
    { min_samples: 1 },
  );
  assert.equal(m.sample_size, 0);
  assert.equal(m.status, 'insufficient');
});

test('groupDriftMetrics：按版本与产线分组，组内独立计算', () => {
  const samples = [
    { output_code: 'y', actual_value: 100, predicted_value: 101, version: 1, line_id: 'L1' },
    { output_code: 'y', actual_value: 100, predicted_value: 103, version: 2, line_id: 'L2' },
    { output_code: 'y', actual_value: 100, predicted_value: 105, version: 2, line_id: 'L1' },
  ];
  const byVersion = groupDriftMetrics(samples, { error_threshold: 1, exceed_ratio_threshold: 0.5, min_samples: 1 }, (s) => ({
    version: s.version ?? null,
    output_code: s.output_code,
  }));
  assert.equal(byVersion.length, 2);
  const v2 = byVersion.find((g) => g.key.version === 2);
  assert.equal(v2?.metrics.sample_size, 2);
  assert.equal(v2?.metrics.mae, 4);
  assert.equal(v2?.metrics.status, 'alert');

  const byLine = groupDriftMetrics(samples, { error_threshold: 2, min_samples: 1 }, (s) => ({
    line_id: s.line_id ?? null,
    output_code: s.output_code,
  }));
  const l1 = byLine.find((g) => g.key.line_id === 'L1');
  assert.equal(l1?.metrics.sample_size, 2);
  assert.equal(l1?.metrics.mae, 3);
  assert.equal(l1?.metrics.exceed_count, 1);
  const l2 = byLine.find((g) => g.key.line_id === 'L2');
  assert.equal(l2?.metrics.sample_size, 1);
  assert.equal(l2?.metrics.mae, 3);
});

test('dailyTrend：按天分组并按日期升序', () => {
  const samples = [
    { output_code: 'y', actual_value: 10, predicted_value: 11, observed_at: '2026-11-02T08:00:00Z' },
    { output_code: 'y', actual_value: 10, predicted_value: 12, observed_at: '2026-11-01T08:00:00Z' },
    { output_code: 'y', actual_value: 10, predicted_value: 13, observed_at: '2026-11-02T20:00:00Z' },
  ];
  const trend = dailyTrend(samples, { error_threshold: 1, min_samples: 1 });
  assert.deepEqual(trend.map((t) => t.day), ['2026-11-01', '2026-11-02']);
  assert.equal(trend[0].metrics.sample_size, 1);
  assert.equal(trend[1].metrics.sample_size, 2);
  assert.equal(trend[1].metrics.mae, 2);
});
