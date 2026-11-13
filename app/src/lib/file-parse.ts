import ExcelJS from 'exceljs';
import { getDocumentProxy, extractText } from 'unpdf';
import mammoth from 'mammoth';
import { readFileBytes } from './files';
import { FileInputError, parseMaxChars, type FileObjectRow, type ParsedFile } from './file-refs';

// 上限配置与批量合并逻辑放在 file-refs.ts（纯逻辑），此处对外保留同名导出
export { parseMaxChars } from './file-refs';

export type ParseKind = 'text' | 'pdf' | 'docx' | 'xlsx';

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log',
  'yaml', 'yml', 'xml', 'html', 'htm', 'sql', 'ini', 'conf',
]);
const TEXT_MIMES = new Set([
  'application/json', 'application/xml', 'application/x-yaml',
  'application/csv', 'application/sql', 'application/x-ndjson',
]);

/** 依据文件名与 MIME 判断解析方式；不支持的类型返回 null */
export function detectParseKind(filename: string, mime: string): ParseKind | null {
  const ext = (filename.toLowerCase().split('.').pop() || '').trim();
  if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (ext === 'docx' || mime === DOCX_MIME) return 'docx';
  if (ext === 'xlsx' || mime === XLSX_MIME) return 'xlsx';
  if (mime.startsWith('text/') || TEXT_MIMES.has(mime) || TEXT_EXTS.has(ext)) return 'text';
  return null;
}

/** 单元格值转纯文本（兼容富文本、超链接、公式结果、日期等） */
function cellToText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value === 'object') {
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map((part) => part.text ?? '').join('');
    }
    if ('text' in value && typeof value.text === 'string') return value.text;
    if ('result' in value) return cellToText(value.result as ExcelJS.CellValue);
    if ('error' in value) return String(value.error);
  }
  return String(value);
}

/** 把 xlsx 工作簿解析为纯文本：每个 sheet 一段，行内单元格用制表符分隔 */
export async function extractXlsxText(buffer: Buffer): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  try {
    // exceljs 的 Buffer 类型是 ArrayBuffer 的别名，运行时仍接收 Node Buffer
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new FileInputError(`无法解析表格文件：${reason}`, 422);
  }

  const sections: string[] = [];
  workbook.eachSheet((sheet) => {
    const lines: string[] = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells: string[] = [];
      for (let col = 1; col <= row.cellCount; col += 1) {
        cells.push(cellToText(row.getCell(col).value));
      }
      const line = cells.join('\t').replace(/\s+$/, '');
      if (line) lines.push(line);
    });
    if (lines.length > 0) {
      sections.push(`【Sheet: ${sheet.name}】\n${lines.join('\n')}`);
    }
  });

  return sections.join('\n\n');
}

/**
 * 把文件内容解析为纯文本。PDF 走 unpdf，DOCX 走 mammoth，XLSX 走 exceljs，
 * 其余按 UTF-8 文本读取。仅在 node 运行时可用，由工作流路由注入给引擎。
 */
export async function parseFileText(
  row: FileObjectRow,
  options: { maxChars?: number } = {},
): Promise<ParsedFile> {
  const kind = detectParseKind(row.filename, row.mime);
  if (!kind) {
    throw new FileInputError(
      `暂不支持解析该文件类型：「${row.filename}」(${row.mime})，当前支持 PDF / DOCX / XLSX / 纯文本`,
      415,
    );
  }

  const buffer = await readFileBytes(row);
  let text = '';
  let pages: number | undefined;

  if (kind === 'pdf') {
    const doc = await getDocumentProxy(new Uint8Array(buffer));
    const res = await extractText(doc, { mergePages: true });
    text = res.text || '';
    pages = res.totalPages;
  } else if (kind === 'docx') {
    const res = await mammoth.extractRawText({ buffer });
    text = res.value || '';
  } else if (kind === 'xlsx') {
    text = await extractXlsxText(buffer);
    if (!text) {
      throw new FileInputError(`表格「${row.filename}」中未提取到文本内容`, 422);
    }
  } else {
    text = buffer.toString('utf8');
  }

  text = text.replace(/\r\n/g, '\n').trim();
  const limit = options.maxChars ?? parseMaxChars();
  const truncated = text.length > limit;
  if (truncated) text = text.slice(0, limit);

  return {
    text,
    filename: row.filename,
    mime: row.mime,
    kind,
    pages,
    truncated,
    chars: text.length,
  };
}
