/**
 * P2.1 检索文本工具（纯函数，可离线测试）。
 *
 * 中文没有空格，PostgreSQL 默认解析器会把整段汉字当成一个词，
 * 因此写入 `search_text` 前先用 Intl.Segmenter('zh', word) 分词，
 * 用空格拼成词串；查询走同一套分词，保证索引/查询词元一致。
 */
import { createHash } from 'node:crypto';

const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff]/g;
const WORD_LIKE = /[\p{L}\p{N}_]+/gu;
const CJK_CHAR = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/;

export const MAX_INDEX_TOKENS = 400;

interface SegmenterPart {
  segment: string;
  isWordLike?: boolean;
}

interface SegmenterLike {
  segment(input: string): Iterable<SegmenterPart>;
}

type SegmenterConstructor = new (
  locale?: string,
  options?: { granularity?: 'word' },
) => SegmenterLike;

function getSegmenter(): SegmenterLike | null {
  const ctor = (Intl as unknown as { Segmenter?: SegmenterConstructor }).Segmenter;
  if (typeof ctor !== 'function') return null;
  try {
    return new ctor('zh', { granularity: 'word' });
  } catch {
    return null;
  }
}

/** 规范化：全角转半角、去零宽字符、去首尾空白（保留换行，切分需要） */
export function normalizeText(input: unknown): string {
  return String(input ?? '')
    .normalize('NFKC')
    .replace(ZERO_WIDTH, '')
    .trim();
}

/** 用于内容去重哈希的规范化：额外合并所有空白 */
export function normalizeForHash(input: unknown): string {
  return normalizeText(input).replace(/\s+/g, ' ');
}

/** 分词：中文按词、英文/数字按词，统一小写 */
export function segmentWords(input: unknown): string[] {
  const text = normalizeText(input);
  if (!text) return [];
  const segmenter = getSegmenter();
  const tokens: string[] = [];
  if (segmenter) {
    for (const part of segmenter.segment(text)) {
      if (!part.isWordLike) continue;
      const value = part.segment.trim().toLowerCase();
      if (value) tokens.push(value);
    }
    return tokens;
  }
  // 兜底：无 Intl.Segmenter 时，汉字按单字、其它按词
  for (const match of text.match(WORD_LIKE) ?? []) {
    if (CJK_CHAR.test(match)) {
      for (const ch of match) tokens.push(ch.toLowerCase());
    } else {
      tokens.push(match.toLowerCase());
    }
  }
  return tokens;
}

/** 写入 search_text 的词串（去重、限长，空格分隔） */
export function buildSearchText(input: unknown, maxTokens = MAX_INDEX_TOKENS): string {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of segmentWords(input)) {
    if (seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= maxTokens) break;
  }
  return tokens.join(' ');
}

/** 查询词串：用于 plainto_tsquery('simple', ...) */
export function buildQueryText(input: unknown): string {
  return segmentWords(input).join(' ');
}

/** 粗略 token 估算：汉字/假名 1 token，其余按空白/标点切词 */
export function estimateTokens(input: unknown): number {
  const text = normalizeText(input);
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    if (CJK_CHAR.test(ch)) cjk += 1;
  }
  const latin = text.match(/[A-Za-z0-9_]+/g)?.length ?? 0;
  return cjk + latin;
}

/** 按 token 预算截断（按字符近似，优先在标点/空白处断开） */
export function truncateByTokens(input: unknown, budget: number): string {
  const text = normalizeText(input);
  if (budget <= 0 || !text) return '';
  if (estimateTokens(text) <= budget) return text;
  let used = 0;
  let index = 0;
  for (const ch of text) {
    const cost = CJK_CHAR.test(ch) ? 1 : /[\s]/.test(ch) ? 0 : /\w/.test(ch) ? 0.25 : 0;
    used += cost;
    index += ch.length;
    if (used >= budget) break;
  }
  return text.slice(0, index).trim();
}

/** 内容哈希：去重、版本比对与引用溯源共用 */
export function hashText(input: unknown): string {
  return createHash('sha256').update(normalizeForHash(input)).digest('hex');
}
