import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_CLAIM_ITEMS,
  claimIdsForGroup,
  newClaimGroupId,
  normalizeExpenseItems,
} from './split';

const tripItems = [
  { invoice_no: 'INV-TRAIN-001', amount_cents: 56_000, category: 'travel' },
  { invoice_no: 'INV-HOTEL-002', amount_cents: 212_000, category: 'hotel' },
];

test('split: 单票旧形态保持兼容（不强制发票号）', () => {
  const plan = normalizeExpenseItems({ amount_cents: 26_800, category: 'travel' });
  assert.equal(plan.multi, false);
  assert.equal(plan.totalCents, 26_800);
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].invoiceNo, null);
  assert.equal(plan.category, 'travel');
});

test('split: 出差两笔票拆成两单，按组总额汇总', () => {
  const plan = normalizeExpenseItems({ amount_cents: 268_000, items: tripItems });
  assert.equal(plan.multi, true);
  assert.equal(plan.items.length, 2);
  assert.equal(plan.totalCents, 268_000);
  assert.equal(plan.items[0].amountCents, 56_000);
  assert.equal(plan.items[1].amountCents, 212_000);
  // 类别不一致记 mixed，供策略按组判定
  assert.equal(plan.category, 'mixed');
});

test('split: 明细合计与申报总额不一致直接拒绝', () => {
  assert.throws(
    () => normalizeExpenseItems({ amount_cents: 268_000, items: [{ ...tripItems[0] }] }),
    /明细合计/,
  );
});

test('split: 同组重复发票号被拒绝', () => {
  assert.throws(
    () =>
      normalizeExpenseItems({
        items: [tripItems[0], { ...tripItems[1], invoice_no: 'INV-TRAIN-001' }],
      }),
    /发票号重复/,
  );
});

test('split: 金额非法 / 缺发票号 / 超条数上限', () => {
  assert.throws(() => normalizeExpenseItems({ items: [{ invoice_no: 'A', amount_cents: 0 }] }), /金额非法/);
  assert.throws(() => normalizeExpenseItems({ items: [{ amount_cents: 100 }] }), /缺少发票号/);
  const tooMany = Array.from({ length: MAX_CLAIM_ITEMS + 1 }, (_, i) => ({
    invoice_no: `INV-${i}`,
    amount_cents: 100,
  }));
  assert.throws(() => normalizeExpenseItems({ items: tooMany }), /最多/);
});

test('split: 组内单据 ID 可读且稳定', () => {
  const groupId = newClaimGroupId();
  assert.match(groupId, /^grp_/);
  assert.deepEqual(claimIdsForGroup(groupId, 2), [`exp_${groupId}_1`, `exp_${groupId}_2`]);
});
