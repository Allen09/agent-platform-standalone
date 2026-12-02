/**
 * P2.1 文本切分（纯函数，可离线测试）。
 *
 * 标题感知：Markdown h1-h6 与表格 Sheet 标记作为标题，记录 heading_path；
 * 预算按 token 估算（默认 700），chunk 间保留约 80 token 的 overlap。
 */
import { estimateTokens, normalizeText } from '../retrieval/text';

export interface TextChunk {
  content: string;
  token_count: number;
  metadata: { heading_path: string[]; seq: number };
}

export interface ChunkOptions {
  chunkSize?: number;
  chunkOverlap?: number;
}

interface HeadingMatch {
  level: number;
  title: string;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** 识别 Markdown 标题与表格 Sheet 标记；仅接受单行段落 */
export function matchHeading(paragraph: string): HeadingMatch | null {
  const lines = paragraph.split('\n');
  if (lines.length !== 1) return null;
  const line = lines[0].trim();
  const md = line.match(/^(#{1,6})\s+(.+)$/);
  if (md) return { level: md[1].length, title: md[2].trim() };
  const sheet = line.match(/^【Sheet:\s*(.+?)】$/);
  if (sheet) return { level: 2, title: sheet[1].trim() };
  return null;
}

/** 从尾部取约 budget 个 token 的文本（用于 overlap） */
export function tailByTokens(text: string, budget: number): string {
  if (budget <= 0 || !text) return '';
  let used = 0;
  let index = text.length;
  while (index > 0) {
    const ch = text[index - 1];
    const cost = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/.test(ch)
      ? 1
      : /\w/.test(ch)
        ? 0.25
        : 0;
    used += cost;
    index -= 1;
    if (used >= budget) break;
  }
  return text.slice(index).trim();
}

/** 超长段落先按句读切，再按长度硬切 */
export function splitLongParagraph(paragraph: string, chunkSize: number): string[] {
  const sentences = paragraph.split(/(?<=[。！？!?；;\n])/).filter((item) => item.trim());
  const pieces: string[] = [];
  let buffer = '';
  for (const sentence of sentences) {
    if (estimateTokens(buffer + sentence) > chunkSize && buffer) {
      pieces.push(buffer.trim());
      buffer = '';
    }
    if (estimateTokens(sentence) > chunkSize) {
      const sliceSize = Math.max(80, chunkSize);
      for (let start = 0; start < sentence.length; start += sliceSize) {
        pieces.push(sentence.slice(start, start + sliceSize).trim());
      }
      continue;
    }
    buffer += sentence;
  }
  if (buffer.trim()) pieces.push(buffer.trim());
  return pieces.filter(Boolean);
}

/** 标题感知切分：按空行分段，累积到 token 预算，overlap 取前一块尾部 */
export function chunkText(input: string, options: ChunkOptions = {}): TextChunk[] {
  const text = normalizeText(input);
  if (!text) return [];
  const chunkSize = clamp(options.chunkSize ?? 700, 120, 4000);
  const overlap = clamp(options.chunkOverlap ?? 80, 0, Math.floor(chunkSize / 2));

  const paragraphs = text.split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  const chunks: Array<{ content: string; headingPath: string[] }> = [];
  let buffer: string[] = [];
  let bufferTokens = 0;
  let headingPath: string[] = [];

  const flush = () => {
    if (buffer.length === 0) return;
    const content = buffer.join('\n\n').trim();
    if (content) chunks.push({ content, headingPath: [...headingPath] });
    buffer = [];
    bufferTokens = 0;
  };

  const appendPiece = (piece: string) => {
    buffer.push(piece);
    bufferTokens += estimateTokens(piece);
  };

  for (const paragraph of paragraphs) {
    const heading = matchHeading(paragraph);
    if (heading) {
      flush();
      headingPath = [...headingPath.slice(0, Math.max(0, heading.level - 1)), heading.title];
      appendPiece(paragraph);
      continue;
    }

    const cost = estimateTokens(paragraph);
    if (cost > chunkSize) {
      flush();
      for (const piece of splitLongParagraph(paragraph, chunkSize)) {
        const pieceCost = estimateTokens(piece);
        if (bufferTokens + pieceCost > chunkSize && buffer.length > 0) {
          flush();
        }
        if (buffer.length === 0 && overlap > 0 && chunks.length > 0) {
          const tail = tailByTokens(chunks[chunks.length - 1].content, overlap);
          if (tail) appendPiece(tail);
        }
        appendPiece(piece);
      }
      continue;
    }

    if (buffer.length > 0 && bufferTokens + cost > chunkSize) {
      flush();
      if (overlap > 0 && chunks.length > 0) {
        const tail = tailByTokens(chunks[chunks.length - 1].content, overlap);
        if (tail) appendPiece(tail);
      }
    }
    appendPiece(paragraph);
  }
  flush();

  return chunks.map((chunk, index) => ({
    content: chunk.content,
    token_count: estimateTokens(chunk.content),
    metadata: { heading_path: chunk.headingPath, seq: index },
  }));
}
