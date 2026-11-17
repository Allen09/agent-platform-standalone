import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { detectParseKind, extractXlsxText, parseFileText, parseMaxChars } from './file-parse';
import { combineParsedFiles, type FileObjectRow, type ParsedFilePart } from './file-refs';
import { getStorage } from './storage';

test('detectParseKind: PDF 按扩展名或 MIME 识别', () => {
  assert.equal(detectParseKind('report.pdf', 'application/octet-stream'), 'pdf');
  assert.equal(detectParseKind('report', 'application/pdf'), 'pdf');
});

test('detectParseKind: DOCX 按扩展名或官方 MIME 识别', () => {
  const mime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  assert.equal(detectParseKind('doc.docx', 'application/zip'), 'docx');
  assert.equal(detectParseKind('doc', mime), 'docx');
});

test('detectParseKind: 文本类扩展名与 MIME', () => {
  assert.equal(detectParseKind('note.txt', 'text/plain'), 'text');
  assert.equal(detectParseKind('data.csv', 'application/octet-stream'), 'text');
  assert.equal(detectParseKind('config', 'application/json'), 'text');
  assert.equal(detectParseKind('readme.md', 'text/markdown'), 'text');
});

test('detectParseKind: XLSX 按扩展名或官方 MIME 识别', () => {
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  assert.equal(detectParseKind('book.xlsx', 'application/zip'), 'xlsx');
  assert.equal(detectParseKind('book', mime), 'xlsx');
});

test('detectParseKind: 不支持的类型返回 null', () => {
  assert.equal(detectParseKind('photo.png', 'image/png'), null);
  assert.equal(detectParseKind('archive.zip', 'application/zip'), null);
});

function toBuffer(data: ArrayBuffer): Buffer {
  return Buffer.from(new Uint8Array(data));
}

test('extractXlsxText: 多 sheet 按【Sheet: 名称】输出，行内用制表符分隔', async () => {
  const wb = new ExcelJS.Workbook();
  const people = wb.addWorksheet('人员');
  people.addRow(['姓名', '年龄']);
  people.addRow(['张三', 28]);
  const notes = wb.addWorksheet('备注');
  notes.addRow(['说明']);
  notes.addRow(['第二行']);

  const buffer = toBuffer(await wb.xlsx.writeBuffer());
  const text = await extractXlsxText(buffer);
  assert.equal(
    text,
    '【Sheet: 人员】\n姓名\t年龄\n张三\t28\n\n【Sheet: 备注】\n说明\n第二行',
  );
});

test('extractXlsxText: 空工作簿返回空文本', async () => {
  const wb = new ExcelJS.Workbook();
  wb.addWorksheet('空表');
  const buffer = toBuffer(await wb.xlsx.writeBuffer());
  assert.equal(await extractXlsxText(buffer), '');
});

test('extractXlsxText: 非法内容给出中文错误', async () => {
  await assert.rejects(
    () => extractXlsxText(Buffer.from('not an xlsx')),
    /无法解析表格文件/,
  );
});

test('parseFileText: 从本地存储读取 xlsx 并抽取文本（存储→解析端到端）', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'file-parse-e2e-'));
  const prevDir = process.env.FILE_STORAGE_DIR;
  process.env.FILE_STORAGE_DIR = dir;
  try {
    const wb = new ExcelJS.Workbook();
    const sheet = wb.addWorksheet('数据');
    sheet.addRow(['名称', '数量']);
    sheet.addRow(['苹果', 3]);
    const bytes = toBuffer(await wb.xlsx.writeBuffer());

    const key = 'user/2026-11/file_test';
    await getStorage('local').put(key, bytes);

    const row: FileObjectRow = {
      id: 'file_test',
      owner_type: 'user',
      owner_id: null,
      filename: '库存.xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      size_bytes: bytes.length,
      sha256: 'x',
      storage_kind: 'local',
      storage_key: key,
      status: 'ready',
      created_by: null,
      created_at: '',
      expires_at: null,
    };

    const parsed = await parseFileText(row);
    assert.equal(parsed.kind, 'xlsx');
    assert.equal(parsed.truncated, false);
    assert.equal(parsed.text, '【Sheet: 数据】\n名称\t数量\n苹果\t3');
  } finally {
    if (prevDir === undefined) delete process.env.FILE_STORAGE_DIR;
    else process.env.FILE_STORAGE_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseMaxChars: 默认 20 万，可通过环境变量调整', () => {
  const prev = process.env.FILE_PARSE_MAX_CHARS;
  delete process.env.FILE_PARSE_MAX_CHARS;
  assert.equal(parseMaxChars(), 200000);

  process.env.FILE_PARSE_MAX_CHARS = '1000';
  assert.equal(parseMaxChars(), 1000);

  process.env.FILE_PARSE_MAX_CHARS = '-5';
  assert.equal(parseMaxChars(), 200000);

  if (prev === undefined) delete process.env.FILE_PARSE_MAX_CHARS;
  else process.env.FILE_PARSE_MAX_CHARS = prev;
});

function part(filename: string, text: string, extra: Partial<ParsedFilePart> = {}): ParsedFilePart {
  return {
    filename,
    text,
    mime: 'text/plain',
    kind: 'text',
    truncated: false,
    chars: text.length,
    ...extra,
  };
}

test('combineParsedFiles: 单文件原样返回，不加标题', () => {
  const out = combineParsedFiles([part('a.txt', 'hello')], 1000);
  assert.equal(out.text, 'hello');
  assert.equal(out.truncated, false);
  assert.equal(out.files.length, 1);
  assert.equal(out.files[0].filename, 'a.txt');
  assert.equal('text' in out.files[0], false);
});

test('combineParsedFiles: 多文件按【文件名】拼接', () => {
  const out = combineParsedFiles([part('a.txt', 'AAA'), part('b.md', 'BBB')], 1000);
  assert.equal(out.text, '【a.txt】\nAAA\n\n【b.md】\nBBB');
  assert.equal(out.files.length, 2);
  assert.deepEqual(out.files.map((f) => f.filename), ['a.txt', 'b.md']);
});

test('combineParsedFiles: 总长度受 maxChars 约束并标记截断', () => {
  const out = combineParsedFiles([part('a.txt', 'x'.repeat(10)), part('b.txt', 'y'.repeat(10))], 8);
  assert.equal(out.text.length, 8);
  assert.equal(out.truncated, true);
});

test('combineParsedFiles: 单文件自身被截断时透传 truncated', () => {
  const out = combineParsedFiles([part('a.pdf', 'pdf text', { truncated: true })], 1000);
  assert.equal(out.truncated, true);
});
