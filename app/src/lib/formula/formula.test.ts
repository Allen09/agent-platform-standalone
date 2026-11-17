import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FormulaError,
  evaluateFormula,
  parseExpression,
  collectVariables,
  inferDimension,
  dimensionOf,
  convertValue,
  parseUnitExpr,
} from './index';

function expectError(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof FormulaError, `期望 FormulaError，实际 ${String(e)}`);
    assert.equal(e.code, code);
    return;
  }
  assert.fail(`期望抛出 ${code}，但没有抛出`);
}

test('正常求值：四则运算 + 白名单函数', () => {
  const expr = '(T_in - T_out) * Cp * Q / 1000';
  const values = { T_in: 1500, T_out: 1450, Cp: 0.9, Q: 120 };
  assert.equal(evaluateFormula(expr, values), (1500 - 1450) * 0.9 * 120 / 1000);
  assert.equal(evaluateFormula('max(a, b, 3) + round(c, 2)', { a: 1, b: 2, c: 1.234 }), 4.23);
  assert.equal(evaluateFormula('sqrt(x^2 + y^2)', { x: 3, y: 4 }), 5);
  assert.equal(evaluateFormula('pi * r^2', { r: 2 }), Math.PI * 4);
  assert.equal(evaluateFormula('-2^2', {}), -4);
  assert.equal(evaluateFormula('2^3^2', {}), 512);
  assert.equal(evaluateFormula('clamp(v, 0, 100)', { v: 120 }), 100);
});

test('未知变量', () => {
  expectError(() => evaluateFormula('a + b', { a: 1 }), 'UNKNOWN_VARIABLE');
  const ast = parseExpression('a + b * c');
  assert.deepEqual(collectVariables(ast).sort(), ['a', 'b', 'c']);
});

test('除零与取模零', () => {
  expectError(() => evaluateFormula('a / 0', { a: 1 }), 'DIV_ZERO');
  expectError(() => evaluateFormula('a % 0', { a: 1 }), 'DIV_ZERO');
  expectError(() => evaluateFormula('sqrt(-1)', {}), 'NUMERIC');
  expectError(() => evaluateFormula('ln(0)', {}), 'NUMERIC');
});

test('量纲不匹配：温度 + 质量流量', () => {
  const lookup = (name: string) => (name === 'T' ? 'K^1' : name === 'Q' ? 'kg^1*s^-1' : null);
  expectError(() => inferDimension(parseExpression('T + Q'), lookup), 'UNIT_MISMATCH');
  // 无声明量纲的变量按未知处理，不误报
  assert.equal(inferDimension(parseExpression('a + b'), () => null), null);
});

test('量纲推导：乘除、幂、sqrt、三角函数', () => {
  const lookup = (name: string) => {
    if (name === 'Q') return 'kg^1*s^-1';
    if (name === 'Cp') return 'm^2*s^-2*K^-1';
    if (name === 'T') return 'K^1';
    return null;
  };
  // Q * Cp * T → kg/s * m²/(s²K) * K = kg*m²/s³（功率）
  assert.equal(inferDimension(parseExpression('Q * Cp * T'), lookup), 'kg^1*m^2*s^-3');
  // 温度差无量纲问题：同量纲相减保持量纲
  assert.equal(inferDimension(parseExpression('T - T2'), (n) => (n.startsWith('T') ? 'K^1' : null)), 'K^1');
  // sqrt(m^2) = m
  assert.equal(inferDimension(parseExpression('sqrt(A)'), () => 'm^2'), 'm^1');
  // 三角函数参数必须无量纲
  expectError(() => inferDimension(parseExpression('sin(T)'), lookup), 'UNIT_MISMATCH');
});

test('安全边界：禁止任意函数/语句/属性访问', () => {
  expectError(() => evaluateFormula('alert(1)', {}), 'UNKNOWN_FUNCTION');
  expectError(() => parseExpression('a; b'), 'SYNTAX');
  expectError(() => parseExpression('a.constructor'), 'SYNTAX');
  expectError(() => parseExpression('[1,2][0]'), 'SYNTAX');
  expectError(() => parseExpression('"abc"'), 'SYNTAX');
  expectError(() => parseExpression('a = 1'), 'SYNTAX');
});

test('单位解析与换算', () => {
  assert.equal(dimensionOf('t/h'), 'kg^1*s^-1');
  assert.equal(dimensionOf('m3/h'), 'm^3*s^-1');
  assert.equal(dimensionOf('J/(kg·K)'), 'm^2*s^-2*K^-1');
  assert.equal(dimensionOf('temperature'), 'K^1');
  assert.equal(dimensionOf('%'), '1');
  assert.equal(convertValue(1, 't', 'kg'), 1000);
  assert.equal(convertValue(25, '℃', 'K'), 298.15);
  assert.equal(convertValue(50, '%', '1'), 0.5);
  assert.equal(convertValue(1, 'h', 's'), 3600);
  assert.equal(convertValue(1, 't/h', 'kg/s'), 1000 / 3600);
  assert.equal(convertValue(1, 'kg', 'm'), null);
  const parsed = parseUnitExpr('kg/m3');
  assert.equal(parsed?.dim, 'kg^1*m^-3');
});
