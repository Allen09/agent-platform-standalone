/**
 * P2.1 检索打分（纯函数）：余弦、RRF 融合、时间衰减。
 */

/** 余弦相似度；维度不一致或零向量返回 0（不抛错，由调用方降级） */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Reciprocal Rank Fusion：score = Σ 1 / (k + rank)，rank 从 1 开始。
 * 输入多路已排序列表，输出 id → 融合分（未出现的路不贡献）。
 */
export function rrfFuse<T>(
  lists: ReadonlyArray<readonly T[]>,
  keyOf: (item: T) => string,
  k = 60,
): Map<string, number> {
  const scores = new Map<string, number>();
  const safeK = k > 0 ? k : 60;
  for (const list of lists) {
    list.forEach((item, index) => {
      const key = keyOf(item);
      if (!key) return;
      scores.set(key, (scores.get(key) ?? 0) + 1 / (safeK + index + 1));
    });
  }
  return scores;
}

/** 时间衰减：最近为 1，按半衰期指数下降；无效时间返回 0 */
export function recencyScore(
  value: Date | string | number | null | undefined,
  now: number = Date.now(),
  halfLifeDays = 14,
): number {
  if (value === null || value === undefined) return 0;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(time)) return 0;
  const ageDays = Math.max(0, (now - time) / (24 * 60 * 60 * 1000));
  const halfLife = halfLifeDays > 0 ? halfLifeDays : 14;
  return Math.pow(0.5, ageDays / halfLife);
}

/** 归一化到 [0,1]（全 0 时保持 0） */
export function normalizeScores(values: readonly number[]): number[] {
  const max = values.reduce((acc, v) => (Number.isFinite(v) && v > acc ? v : acc), 0);
  if (max <= 0) return values.map(() => 0);
  return values.map((v) => (Number.isFinite(v) ? Math.max(0, v) / max : 0));
}
