import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DATA_SOURCE_HEALTH_STATUSES,
  DATA_SOURCE_STATUS_META,
  isDataSourceUnhealthy,
  normalizeDataSourceHealthStatus,
} from './data-source-status';

test('数据源状态集合：not_applicable 独立于 unhealthy', () => {
  assert.deepEqual(DATA_SOURCE_HEALTH_STATUSES, ['unknown', 'healthy', 'unhealthy', 'not_applicable']);
  assert.equal(isDataSourceUnhealthy('unhealthy'), true);
  assert.equal(isDataSourceUnhealthy('not_applicable'), false);
  assert.equal(isDataSourceUnhealthy('healthy'), false);
  assert.equal(isDataSourceUnhealthy(undefined), false);
  assert.equal(isDataSourceUnhealthy(null), false);
});

test('按故障筛选：只统计 unhealthy，不把 not_applicable 算进去', () => {
  const failureStatuses = DATA_SOURCE_HEALTH_STATUSES.filter(isDataSourceUnhealthy);
  assert.deepEqual(failureStatuses, ['unhealthy']);
});

test('状态文案与色调：不适用为中性灰，异常才是告警红', () => {
  assert.equal(DATA_SOURCE_STATUS_META.not_applicable.label, '不适用');
  assert.equal(DATA_SOURCE_STATUS_META.not_applicable.tone, 'neutral');
  assert.equal(DATA_SOURCE_STATUS_META.unhealthy.label, '异常');
  assert.equal(DATA_SOURCE_STATUS_META.unhealthy.tone, 'danger');
  assert.equal(normalizeDataSourceHealthStatus('not_applicable'), 'not_applicable');
  assert.equal(normalizeDataSourceHealthStatus('legacy-value'), 'unknown');
});
