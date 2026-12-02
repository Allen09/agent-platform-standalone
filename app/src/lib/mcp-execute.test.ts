import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  executeMcpConnectionTool,
  toToolJsonSchema,
  type McpQueryFn,
  type McpToolRow,
} from './mcp-execute';

const enabledTool: McpToolRow = {
  id: 'mcp_tool_weather',
  name: '查询天气',
  source_service: 'weather-mcp',
  status: 'enabled',
};

/** 记录查询语句并返回固定行，避免测试依赖真实数据库 */
function fakeQuery(rows: unknown[]): { query: McpQueryFn; calls: Array<{ text: string; params?: unknown[] }> } {
  const calls: Array<{ text: string; params?: unknown[] }> = [];
  const query: McpQueryFn = async (text, params) => {
    calls.push({ text, params });
    return { rows };
  };
  return { query, calls };
}

describe('toToolJsonSchema', () => {
  it('标准对象写法原样透传', () => {
    const schema = { type: 'object', properties: { city: { type: 'string' } } };
    assert.deepEqual(toToolJsonSchema(schema), schema);
  });

  it('参数数组归一化为 object schema，并保留必填项', () => {
    const normalized = toToolJsonSchema([
      { name: 'city', type: 'string', required: true, description: '城市名' },
      { name: 'days', type: 'number' },
    ]);
    assert.deepEqual(normalized, {
      type: 'object',
      properties: {
        city: { type: 'string', description: '城市名' },
        days: { type: 'number' },
      },
      required: ['city'],
    });
  });

  it('空数组返回空 properties 且不带 required', () => {
    assert.deepEqual(toToolJsonSchema([]), { type: 'object', properties: {} });
    assert.deepEqual(toToolJsonSchema(null), { type: 'object', properties: {} });
  });
});

describe('executeMcpConnectionTool', () => {
  it('工具已禁用时不查询连接', async () => {
    const { query, calls } = fakeQuery([]);
    const result = await executeMcpConnectionTool({ ...enabledTool, status: 'disabled' }, {}, query);
    assert.equal(result.executed, false);
    assert.equal(result.result, null);
    assert.equal(result.error, '工具已禁用，无法执行');
    assert.equal(calls.length, 0);
  });

  it('缺 source_service 或属于机理工具时拒绝在 MCP 通道执行', async () => {
    for (const source_service of [undefined, '', 'mechanism']) {
      const { query, calls } = fakeQuery([]);
      const result = await executeMcpConnectionTool({ ...enabledTool, source_service }, {}, query);
      assert.equal(result.executed, false);
      assert.equal(result.error, '该工具不属于 MCP 连接，无法在对话中直接执行');
      assert.equal(calls.length, 0);
    }
  });

  it('连接不存在时返回可读错误，并按连接名查询', async () => {
    const { query, calls } = fakeQuery([]);
    const result = await executeMcpConnectionTool(enabledTool, { city: '杭州' }, query);
    assert.equal(result.executed, false);
    assert.equal(result.error, '未找到所属 MCP 连接「weather-mcp」，请先在连接管理中配置');
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params, ['weather-mcp']);
  });

  it('连接未就绪时报告实际状态', async () => {
    const { query } = fakeQuery([{ id: 'mcp_conn_1', status: 'disconnected' }]);
    const result = await executeMcpConnectionTool(enabledTool, {}, query);
    assert.equal(result.executed, false);
    assert.equal(result.error, '所属 MCP 连接「weather-mcp」当前状态为 disconnected，未就绪，请先检查连接');
  });

  it('连接就绪时仍返回桩错误，并带上参数个数', async () => {
    const { query } = fakeQuery([{ id: 'mcp_conn_1', status: 'connected' }]);
    const result = await executeMcpConnectionTool(enabledTool, { city: '杭州', days: 3 }, query);
    assert.equal(result.executed, false);
    assert.equal(result.result, null);
    assert.equal(
      result.error,
      '工具「查询天气」的 MCP 客户端调用尚未接入（收到 2 个参数），当前为桩实现。',
    );
  });
});
