import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RETENTION_BATCH_SIZE,
  RETENTION_MAX_BATCH_SIZE,
  RETENTION_TICK_INTERVAL_MS,
  resolveRetentionSchedulerConfig,
} from './scheduler';

test('保留调度默认开启，间隔 6h、批量 200', () => {
  const config = resolveRetentionSchedulerConfig({});
  assert.equal(config.enabled, true);
  assert.equal(config.interval_ms, RETENTION_TICK_INTERVAL_MS);
  assert.equal(config.batch_size, RETENTION_BATCH_SIZE);
  assert.equal(config.disabled_reason, null);
});

test('保留调度总开关支持多个环境变量别名', () => {
  for (const key of [
    'KERNEL_RETENTION_DISABLED',
    'KERNEL_RETENTION_SCHEDULER_DISABLED',
    'RETENTION_DISABLED',
    'RETENTION_SCHEDULER_DISABLED',
  ]) {
    const config = resolveRetentionSchedulerConfig({ [key]: '1' });
    assert.equal(config.enabled, false, key);
    assert.equal(config.disabled_reason, 'disabled_by_env', key);
  }
  assert.equal(resolveRetentionSchedulerConfig({ KERNEL_RETENTION_DISABLED: '0' }).enabled, true);
});

test('保留间隔可配置，非法值回退默认值', () => {
  assert.equal(
    resolveRetentionSchedulerConfig({ KERNEL_RETENTION_INTERVAL_MS: '900000' }).interval_ms,
    900000,
  );
  assert.equal(
    resolveRetentionSchedulerConfig({ KERNEL_RETENTION_INTERVAL_MS: 'abc' }).interval_ms,
    RETENTION_TICK_INTERVAL_MS,
  );
  assert.equal(
    resolveRetentionSchedulerConfig({ KERNEL_RETENTION_INTERVAL_MS: '10' }).interval_ms,
    RETENTION_TICK_INTERVAL_MS,
  );
});

test('保留批量上限受限，避免长事务', () => {
  assert.equal(
    resolveRetentionSchedulerConfig({ KERNEL_RETENTION_BATCH_SIZE: '50' }).batch_size,
    50,
  );
  assert.equal(
    resolveRetentionSchedulerConfig({ KERNEL_RETENTION_BATCH_SIZE: '99999' }).batch_size,
    RETENTION_MAX_BATCH_SIZE,
  );
  assert.equal(
    resolveRetentionSchedulerConfig({ KERNEL_RETENTION_BATCH_SIZE: '0' }).batch_size,
    RETENTION_BATCH_SIZE,
  );
});
