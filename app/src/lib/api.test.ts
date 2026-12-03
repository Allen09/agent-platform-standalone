import assert from 'node:assert/strict';
import test from 'node:test';

import { ApiHttpError, parseApiResponse } from './api';

test('空响应体：抛带状态码的可读错误，而非原始 JSON 解析错误', async () => {
  const res = new Response('', { status: 500 });
  await assert.rejects(
    () => parseApiResponse(res),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 500);
      assert.match(err.message, /HTTP 500/);
      assert.match(err.message, /空响应/);
      assert.doesNotMatch(err.message, /Unexpected end of JSON input/);
      return true;
    },
  );
});

test('非 JSON 响应：抛带状态码的可读错误并提示响应类型', async () => {
  const res = new Response('<html><body>Bad Gateway</body></html>', {
    status: 502,
    headers: { 'Content-Type': 'text/html' },
  });
  await assert.rejects(
    () => parseApiResponse(res),
    (err: unknown) => {
      assert.ok(err instanceof ApiHttpError);
      assert.equal(err.status, 502);
      assert.match(err.message, /HTTP 502/);
      assert.match(err.message, /非 JSON/);
      assert.match(err.message, /HTML 错误页/);
      return true;
    },
  );
});

test('正常 JSON 响应：返回数据并附带实际 HTTP 状态码', async () => {
  const res = Response.json(
    { code: 0, msg: 'success', data: { items: [] } },
    { status: 200 },
  );
  const result = await parseApiResponse<{ items: unknown[] }>(res);
  assert.equal(result.code, 0);
  assert.deepEqual(result.data, { items: [] });
  assert.equal(result.httpStatus, 200);
});

test('非 2xx 但仍是 JSON：保留服务端 msg 并附带状态码', async () => {
  const res = Response.json({ code: 1, msg: '记忆不存在', data: null }, { status: 404 });
  const result = await parseApiResponse(res);
  assert.equal(result.code, 1);
  assert.equal(result.msg, '记忆不存在');
  assert.equal(result.httpStatus, 404);
});
