import { test } from "node:test";
import assert from "node:assert/strict";
import {
  safeEvalBoolean,
  safeEvalValue,
  renderTemplate,
} from "./safe-expr";

// ============ safeEvalBoolean ============

test("safeEvalBoolean: 空表达式返回 false", () => {
  assert.equal(safeEvalBoolean("", {}), false);
  assert.equal(safeEvalBoolean("   ", {}), false);
});

test("safeEvalBoolean: 布尔字面量", () => {
  assert.equal(safeEvalBoolean("true", {}), true);
  assert.equal(safeEvalBoolean("false", {}), false);
});

test("safeEvalBoolean: 数值比较", () => {
  assert.equal(safeEvalBoolean("age > 18", { age: 20 }), true);
  assert.equal(safeEvalBoolean("age > 18", { age: 18 }), false);
  assert.equal(safeEvalBoolean("age >= 18", { age: 18 }), true);
  assert.equal(safeEvalBoolean("age < 18", { age: 17 }), true);
  assert.equal(safeEvalBoolean("age <= 17", { age: 17 }), true);
});

test("safeEvalBoolean: 相等比较（数字与字符串）", () => {
  assert.equal(safeEvalBoolean("status == 'active'", { status: "active" }), true);
  assert.equal(safeEvalBoolean("status != 'active'", { status: "banned" }), true);
  // 数字相等
  assert.equal(safeEvalBoolean("count == 0", { count: 0 }), true);
});

test("safeEvalBoolean: 逻辑与/或/非", () => {
  assert.equal(safeEvalBoolean("a && b", { a: true, b: true }), true);
  assert.equal(safeEvalBoolean("a && b", { a: true, b: false }), false);
  assert.equal(safeEvalBoolean("a || b", { a: false, b: true }), true);
  assert.equal(safeEvalBoolean("!a", { a: false }), true);
  assert.equal(safeEvalBoolean("!(a && b)", { a: true, b: true }), false);
});

test("safeEvalBoolean: 括号优先级", () => {
  assert.equal(
    safeEvalBoolean("(a || b) && c", { a: true, b: false, c: true }),
    true,
  );
  assert.equal(
    safeEvalBoolean("a || (b && c)", { a: false, b: true, c: false }),
    false,
  );
});

test("safeEvalBoolean: 点路径变量", () => {
  const ctx = { user: { profile: { age: 25, active: true } } };
  assert.equal(safeEvalBoolean("user.profile.age >= 18", ctx), true);
  assert.equal(safeEvalBoolean("user.profile.active", ctx), true);
});

test("safeEvalBoolean: 缺失变量解析为 undefined，比较时按字符串处理", () => {
  // resolvePath 返回 undefined，比较时被 String() 转为 "undefined"
  assert.equal(safeEvalBoolean("missing == 'x'", {}), false);
  assert.equal(safeEvalBoolean("missing != 'x'", {}), true);
});

test("safeEvalBoolean: 非法表达式抛出", () => {
  assert.throws(() => safeEvalBoolean("age >", {}), /意外|期望/);
  assert.throws(() => safeEvalBoolean("(age", {}), /期望/);
});

// ============ safeEvalValue ============

test("safeEvalValue: 返回原始数字", () => {
  assert.equal(safeEvalValue("42", {}), 42);
});

test("safeEvalValue: 返回原始字符串", () => {
  assert.equal(safeEvalValue("'hello'", {}), "hello");
});

test("safeEvalValue: 返回变量值", () => {
  assert.equal(safeEvalValue("name", { name: "alice" }), "alice");
});

test("safeEvalValue: 空表达式返回 undefined", () => {
  assert.equal(safeEvalValue("", {}), undefined);
});

test("safeEvalValue: 转义字符", () => {
  assert.equal(safeEvalValue("'a\\nb'", {}), "a\nb");
  assert.equal(safeEvalValue("'a\\tb'", {}), "a\tb");
});

// ============ renderTemplate ============

test("renderTemplate: 简单变量替换", () => {
  assert.equal(renderTemplate("Hello {{name}}", { name: "World" }), "Hello World");
});

test("renderTemplate: 点路径", () => {
  assert.equal(
    renderTemplate("{{user.name}}", { user: { name: "Bob" } }),
    "Bob",
  );
});

test("renderTemplate: 缺失变量替换为空串", () => {
  assert.equal(renderTemplate("Hi {{missing}}", {}), "Hi ");
});

test("renderTemplate: 对象变量 JSON 序列化", () => {
  assert.equal(
    renderTemplate("{{data}}", { data: { a: 1 } }),
    JSON.stringify({ a: 1 }),
  );
});

test("renderTemplate: 空模板返回空串", () => {
  assert.equal(renderTemplate("", {}), "");
});

test("renderTemplate: 多个变量", () => {
  assert.equal(
    renderTemplate("{{a}}-{{b}}", { a: "x", b: "y" }),
    "x-y",
  );
});
