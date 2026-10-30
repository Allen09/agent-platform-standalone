import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateCron, computeNextRun, previewNextRuns } from './scheduler';

test('validateCron: 合法表达式返回 null', () => {
  assert.equal(validateCron('*/5 * * * *', 'Asia/Shanghai'), null);
  assert.equal(validateCron('0 9 * * 1-5', 'Asia/Shanghai'), null);
  assert.equal(validateCron('0 0 1 * *', 'UTC'), null);
});

test('validateCron: 非法表达式返回错误描述', () => {
  assert.ok(validateCron('not a cron', 'Asia/Shanghai'));
  assert.ok(validateCron('99 99 * * *', 'Asia/Shanghai'));
});

test('computeNextRun: 每 5 分钟对齐到下一个 5 分钟刻度', () => {
  const from = new Date('2026-01-01T02:02:00Z');
  const next = computeNextRun('*/5 * * * *', 'Asia/Shanghai', from);
  assert.ok(next);
  assert.equal(next!.toISOString(), '2026-01-01T02:05:00.000Z');
});

test('computeNextRun: 按指定时区计算每天 09:00', () => {
  // 2026-01-01T02:00:00Z = 上海时间 10:00，已过当天 09:00 -> 次日 09:00 (+08) = 01:00Z
  const from = new Date('2026-01-01T02:00:00Z');
  const next = computeNextRun('0 9 * * *', 'Asia/Shanghai', from);
  assert.ok(next);
  assert.equal(next!.toISOString(), '2026-01-02T01:00:00.000Z');
});

test('computeNextRun: 同一 cron 在不同时区得到不同触发点', () => {
  const from = new Date('2026-01-01T02:00:00Z');
  const sh = computeNextRun('0 9 * * *', 'Asia/Shanghai', from);
  const utc = computeNextRun('0 9 * * *', 'UTC', from);
  assert.ok(sh && utc);
  assert.notEqual(sh!.toISOString(), utc!.toISOString());
  assert.equal(utc!.toISOString(), '2026-01-01T09:00:00.000Z');
});

test('computeNextRun: 非法 cron 返回 null', () => {
  assert.equal(computeNextRun('bad cron', 'Asia/Shanghai'), null);
});

test('previewNextRuns: 返回指定条数且严格递增', () => {
  const from = new Date('2026-01-01T02:02:00Z');
  const runs = previewNextRuns('*/5 * * * *', 'Asia/Shanghai', 3, from);
  assert.equal(runs.length, 3);
  assert.equal(runs[0].toISOString(), '2026-01-01T02:05:00.000Z');
  assert.equal(runs[1].toISOString(), '2026-01-01T02:10:00.000Z');
  assert.equal(runs[2].toISOString(), '2026-01-01T02:15:00.000Z');
});

test('previewNextRuns: 非法 cron 返回空数组', () => {
  assert.deepEqual(previewNextRuns('bad cron', 'Asia/Shanghai', 3), []);
});
