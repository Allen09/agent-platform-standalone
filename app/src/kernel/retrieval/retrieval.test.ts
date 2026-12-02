import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildQueryText,
  buildSearchText,
  estimateTokens,
  hashText,
  normalizeText,
  segmentWords,
  truncateByTokens,
} from './text';
import { cosineSimilarity, normalizeScores, recencyScore, rrfFuse } from './scoring';
import { chunkText, matchHeading } from '../knowledge/chunk';

test('分词：中文按词切分，英文统一小写', () => {
  const tokens = segmentWords('差旅报销 Standard 2026');
  assert.ok(tokens.length >= 2);
  assert.ok(tokens.includes('standard'));
  assert.ok(tokens.includes('2026'));
  for (const token of tokens) {
    assert.equal(token, token.toLowerCase());
  }
});

test('分词：空输入与零宽字符被清理', () => {
  assert.deepEqual(segmentWords('   '), []);
  assert.equal(normalizeText('报销\u200b标准'), '报销标准');
  assert.equal(buildQueryText(''), '');
});

test('search_text：去重且限制词元数量', () => {
  const text = buildSearchText('报销 报销 标准 流程');
  const tokens = text.split(' ');
  assert.equal(new Set(tokens).size, tokens.length);
  assert.equal(buildSearchText('报销 标准', 1).split(' ').length, 1);
});

test('内容哈希：空白差异归一为同一哈希', () => {
  assert.equal(hashText('差旅  报销\n标准'), hashText('差旅 报销 标准'));
  assert.notEqual(hashText('差旅报销'), hashText('差旅 报销'));
});

test('token 估算与截断', () => {
  const text = '差旅报销标准为每天 500 元，超过部分需要审批。';
  const tokens = estimateTokens(text);
  assert.ok(tokens > 5);
  const truncated = truncateByTokens(text, 5);
  assert.ok(truncated.length < text.length);
  assert.ok(estimateTokens(truncated) <= 8);
});

test('余弦相似度：同向、正交、维度不一致', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
});

test('RRF 融合：两路都命中的条目分数最高', () => {
  const fused = rrfFuse(
    [['a', 'b', 'c'], ['c', 'd']],
    (item) => item,
    60,
  );
  assert.ok((fused.get('c') ?? 0) > (fused.get('a') ?? 0));
  assert.ok((fused.get('a') ?? 0) > (fused.get('d') ?? 0));
});

test('分数归一与时间衰减', () => {
  assert.deepEqual(normalizeScores([0, 5, 10]), [0, 0.5, 1]);
  assert.deepEqual(normalizeScores([0, 0]), [0, 0]);
  const now = Date.now();
  assert.ok(recencyScore(now, now) > recencyScore(now - 30 * 86400000, now));
  assert.equal(recencyScore(null, now), 0);
});

test('切分：标题进入 heading_path，seq 连续', () => {
  const text = [
    '# 差旅报销制度',
    '',
    '本制度适用于全体员工。',
    '',
    '## 报销标准',
    '',
    '一线城市每天 500 元，二线城市每天 350 元。',
    '',
    '## 审批流程',
    '',
    '提交申请后由直属主管审批，超过 5000 元需要财务复核。',
  ].join('\n');

  const chunks = chunkText(text, { chunkSize: 120, chunkOverlap: 20 });
  assert.ok(chunks.length >= 2);
  chunks.forEach((chunk, index) => {
    assert.equal(chunk.metadata.seq, index);
    assert.ok(chunk.content.length > 0);
    assert.ok(chunk.token_count > 0);
  });
  assert.deepEqual(chunks[0].metadata.heading_path, ['差旅报销制度']);
  assert.ok(
    chunks.some((chunk) => chunk.metadata.heading_path.includes('报销标准')),
  );
});

test('切分：超长段落被硬切且不丢内容', () => {
  const longParagraph = '这是一个很长的段落。'.repeat(60);
  const chunks = chunkText(longParagraph, { chunkSize: 120, chunkOverlap: 0 });
  assert.ok(chunks.length > 1);
  const joined = chunks.map((chunk) => chunk.content).join('');
  assert.ok(joined.includes('这是一个很长的段落。'));
});

test('切分：Sheet 标记识别为二级标题', () => {
  assert.deepEqual(matchHeading('【Sheet: 报销明细】'), {
    level: 2,
    title: '报销明细',
  });
  assert.equal(matchHeading('普通文本'), null);
  assert.deepEqual(chunkText(''), []);
});
