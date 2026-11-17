import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModelKind } from './mechanism';

test('normalizeModelKind：白名单内的值原样返回', () => {
  assert.equal(normalizeModelKind('mechanism'), 'mechanism');
  assert.equal(normalizeModelKind('hybrid'), 'hybrid');
});

test('normalizeModelKind：缺省（undefined/null/空串）默认 mechanism', () => {
  assert.equal(normalizeModelKind(undefined), 'mechanism');
  assert.equal(normalizeModelKind(null), 'mechanism');
  assert.equal(normalizeModelKind(''), 'mechanism');
});

test('normalizeModelKind：非法值返回 400 且提示可选值', () => {
  for (const bad of ['mixed', 'HYBRID', 'llm', 0, 1, true, {}]) {
    assert.throws(
      () => normalizeModelKind(bad),
      (err: unknown) => {
        const e = err as { status?: number; message?: string };
        return e.status === 400 && /模型种类非法/.test(String(e.message));
      },
    );
  }
});
