import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashPercent, matchGrayConfig, normalizeGrayConfig } from './mechanism-gray';

const MODEL = 'mech_model_demo';

test('hashPercent：确定性且分布在 0~99', () => {
  assert.equal(hashPercent('a'), hashPercent('a'));
  let min = 100;
  let max = -1;
  for (let i = 0; i < 2000; i += 1) {
    const v = hashPercent(`${MODEL}:line_${i}`);
    assert.ok(v >= 0 && v <= 99);
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  assert.ok(min < 5 && max > 94, `分布范围异常：${min}~${max}`);
});

test('hashPercent：仅尾部不同的 key 也能均匀散开（10 个桶每桶 8%~12%）', () => {
  const counts = new Array(10).fill(0);
  const n = 5000;
  for (let i = 0; i < n; i += 1) counts[Math.floor(hashPercent(`${MODEL}:tenant_t${i}`) / 10)] += 1;
  for (const c of counts) {
    const ratio = c / n;
    assert.ok(ratio > 0.08 && ratio < 0.12, `桶分布不均：${counts.join(',')}`);
  }
});

test('归一化：旧配置 percent 回落到 line_percent，白名单保留', () => {
  const cfg = normalizeGrayConfig({ enabled: 1, percent: 30, line_ids: ['line_bf_1'] });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.percent, 30);
  assert.equal(cfg.linePercent, 30);
  assert.deepEqual(cfg.lineIds, ['line_bf_1']);
  assert.deepEqual(cfg.tenantIds, []);
});

test('灰度边界：0% 永不命中，100% 在提供上下文时必命中', () => {
  const zero = normalizeGrayConfig({ enabled: 1, percent: 0 });
  assert.equal(matchGrayConfig(zero, { lineId: 'line_bf_1' }, MODEL).hit, false);

  const full = normalizeGrayConfig({ enabled: 1, percent: 100 });
  assert.equal(matchGrayConfig(full, { lineId: 'line_bf_1' }, MODEL).hit, true);
  // 未提供产线的调用不参与产线百分比维度（与旧行为一致）
  assert.equal(matchGrayConfig(full, {}, MODEL).hit, false);
});

test('产线百分比 30%：命中率贴近配置值', () => {
  const cfg = normalizeGrayConfig({ enabled: 1, percent: 30 });
  let hit = 0;
  const n = 2000;
  for (let i = 0; i < n; i += 1) {
    if (matchGrayConfig(cfg, { lineId: `line_${i}` }, MODEL).hit) hit += 1;
  }
  const ratio = hit / n;
  assert.ok(ratio > 0.25 && ratio < 0.35, `产线 30% 实际命中率 ${(ratio * 100).toFixed(2)}%`);
});

test('租户白名单 100% 优先命中，即使产线百分比为 0', () => {
  const cfg = normalizeGrayConfig({ enabled: 1, percent: 0, tenant_ids: ['tenant_a'] });
  const hit = matchGrayConfig(cfg, { lineId: 'line_1', tenantId: 'tenant_a' }, MODEL);
  assert.equal(hit.hit, true);
  assert.equal(hit.rule, 'tenant_whitelist:tenant=tenant_a');
  // 其它租户不受白名单影响，产线比例为 0 时不命中
  assert.equal(matchGrayConfig(cfg, { lineId: 'line_2', tenantId: 'tenant_b' }, MODEL).hit, false);
});

test('组合权重：产线 30% + 指定租户 100%，租户全中且产线约 30%', () => {
  const cfg = normalizeGrayConfig({
    enabled: 1,
    line_percent: 30,
    percent: 30,
    tenant_ids: ['tenant_a'],
  });
  // 租户白名单 100%：任意产线都命中
  for (const lineId of ['line_1', 'line_2', 'line_3']) {
    assert.equal(matchGrayConfig(cfg, { lineId, tenantId: 'tenant_a' }, MODEL).hit, true);
  }
  // 非白名单租户：只按产线 30% 命中
  let hit = 0;
  const n = 1000;
  for (let i = 0; i < n; i += 1) {
    if (matchGrayConfig(cfg, { lineId: `line_${i}`, tenantId: 'tenant_b' }, MODEL).hit) hit += 1;
  }
  assert.ok(hit / n > 0.25 && hit / n < 0.35, `产线维度命中率 ${(hit / n * 100).toFixed(2)}%`);
});

test('请求特征：批次号白名单与百分比分流', () => {
  const cfg = normalizeGrayConfig({ enabled: 1, tag_key: 'batch_no', tag_values: ['B2026-1104-01'] });
  const hit = matchGrayConfig(cfg, { tags: { batch_no: 'B2026-1104-01' } }, MODEL);
  assert.equal(hit.hit, true);
  assert.equal(hit.rule, 'tag_whitelist:batch_no=B2026-1104-01');
  // 其它批次未配置百分比 → 不命中
  assert.equal(matchGrayConfig(cfg, { tags: { batch_no: 'B2026-1104-02' } }, MODEL).hit, false);

  const pct = normalizeGrayConfig({ enabled: 1, tag_key: 'batch_no', tag_percent: 50 });
  let hits = 0;
  const n = 1000;
  for (let i = 0; i < n; i += 1) {
    if (matchGrayConfig(pct, { tags: { batch_no: `B-${i}` } }, MODEL).hit) hits += 1;
  }
  assert.ok(hits / n > 0.45 && hits / n < 0.55, `批次号 50% 命中率 ${(hits / n * 100).toFixed(2)}%`);
});

test('多维同时命中只算一次灰度，via 记录全部命中维度', () => {
  const cfg = normalizeGrayConfig({
    enabled: 1,
    line_percent: 100,
    user_percent: 100,
    tag_key: 'batch_no',
    tag_percent: 100,
  });
  const res = matchGrayConfig(
    cfg,
    { lineId: 'line_1', userId: 'u1', tags: { batch_no: 'B-1' } },
    MODEL,
  );
  assert.equal(res.hit, true);
  // 白名单阶段未命中，百分比阶段三个维度都命中
  assert.deepEqual(res.via.sort(), ['percent', 'tag_percent', 'user_percent'].sort());
});

test('关闭 enabled 时无论配置如何都不命中', () => {
  const cfg = normalizeGrayConfig({ enabled: 0, line_ids: ['line_1'], tenant_ids: ['tenant_a'] });
  assert.equal(matchGrayConfig(cfg, { lineId: 'line_1', tenantId: 'tenant_a' }, MODEL).hit, false);
});
