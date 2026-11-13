import test from 'node:test';
import assert from 'node:assert/strict';
import { getAdapter } from './provider';
import { isResponseFormatUnsupported } from '../litellm';
import type { ProviderConfig } from './types';

const cfg: ProviderConfig = {
  modelName: 'localQwen',
  provider: 'custom',
  apiBase: 'http://127.0.0.1:8001/v1',
  apiKey: 'test-key',
  connectTimeout: 1000,
  readTimeout: 1000,
  maxRetries: 0,
  retryInterval: 0,
  backoff: 'none',
  inputPrice: 0,
  outputPrice: 0,
};

const format = {
  type: 'json_schema',
  json_schema: {
    name: 'proposal',
    strict: true,
    schema: { type: 'object', additionalProperties: false },
  },
};

test('直连请求体透传 response_format', () => {
  const adapter = getAdapter('custom');
  const body = adapter.buildBody(cfg, {
    model: cfg.modelName,
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    timeout: 1000,
    response_format: format,
  });
  assert.deepEqual(body.response_format, format);
});

test('未提供 response_format 时不写入该字段', () => {
  const adapter = getAdapter('custom');
  const body = adapter.buildBody(cfg, {
    model: cfg.modelName,
    messages: [{ role: 'user', content: 'hi' }],
    stream: false,
    timeout: 1000,
  });
  assert.equal('response_format' in body, false);
});

test('仅明确“参数不支持”才判定为可降级', () => {
  assert.equal(
    isResponseFormatUnsupported(400, {
      error: { message: 'response_format is unsupported by this model' },
    }),
    true,
  );
  assert.equal(
    isResponseFormatUnsupported(422, { message: 'json_schema: unknown field' }),
    true,
  );
  assert.equal(
    isResponseFormatUnsupported(400, { error: { message: 'invalid model name' } }),
    false,
  );
  assert.equal(
    isResponseFormatUnsupported(500, {
      error: { message: 'response_format unsupported' },
    }),
    false,
  );
  assert.equal(
    isResponseFormatUnsupported(429, { error: { message: 'rate limit exceeded' } }),
    false,
  );
});
