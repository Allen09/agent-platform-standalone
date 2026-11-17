import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FileInputError,
  FileQuotaError,
  fileQuotaLimits,
  formatMb,
  guessMimeFromExt,
  isProbablyText,
  maxUploadBytes,
  resolveUploadMime,
  sanitizeFilename,
  sniffMime,
} from "./files";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const gif = Buffer.from("GIF89a\x01\x00\x01\x00", "binary");
const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBP")]);
const pdf = Buffer.from("%PDF-1.4\n%fake\n");
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x00, 0x00]);

// ============ sanitizeFilename ============

test("sanitizeFilename: 去掉路径，只保留文件名", () => {
  assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeFilename("C:\\docs\\合同.pdf"), "合同.pdf");
  assert.equal(sanitizeFilename("/tmp/a.txt"), "a.txt");
});

test("sanitizeFilename: 过滤非法字符并限制长度", () => {
  assert.equal(sanitizeFilename('a<b>c:"d"|e?f*.txt'), "a_b_c__d__e_f_.txt");
  assert.equal(sanitizeFilename("   "), "file");
  assert.equal(sanitizeFilename(""), "file");
  const long = "x".repeat(200) + ".txt";
  assert.ok(Array.from(sanitizeFilename(long)).length <= 120);
});

// ============ sniffMime ============

test("sniffMime: 识别常见文件头", () => {
  assert.equal(sniffMime(png), "image/png");
  assert.equal(sniffMime(jpeg), "image/jpeg");
  assert.equal(sniffMime(gif), "image/gif");
  assert.equal(sniffMime(webp), "image/webp");
  assert.equal(sniffMime(pdf), "application/pdf");
  assert.equal(sniffMime(zip), "application/zip");
  assert.equal(sniffMime(Buffer.from("hello")), null);
});

// ============ isProbablyText ============

test("isProbablyText: 文本 / 二进制判定", () => {
  assert.equal(isProbablyText(Buffer.from("这是一段中文文本")), true);
  assert.equal(isProbablyText(Buffer.from([0x00, 0x01, 0x02, 0x03])), false);
  assert.equal(isProbablyText(Buffer.from([])), true);
});

// ============ guessMimeFromExt ============

test("guessMimeFromExt: 按扩展名推断", () => {
  assert.equal(guessMimeFromExt("a.MD"), "text/markdown");
  assert.equal(guessMimeFromExt("a.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  assert.equal(guessMimeFromExt("noext"), null);
});

// ============ resolveUploadMime ============

test("resolveUploadMime: 魔数优先于声明类型", () => {
  // 声明为文本，实际是 PNG → 以真实类型为准
  assert.equal(resolveUploadMime(png, "a.png", "text/plain"), "image/png");
  assert.equal(resolveUploadMime(pdf, "a.pdf", "application/octet-stream"), "application/pdf");
});

test("resolveUploadMime: 文本类依赖声明/扩展名 + 文本判定", () => {
  assert.equal(resolveUploadMime(Buffer.from("# 标题"), "readme.md", "text/markdown"), "text/markdown");
  assert.equal(resolveUploadMime(Buffer.from('{"a":1}'), "d.json", undefined), "application/json");
});

test("resolveUploadMime: docx/xlsx 走 zip 容器分支", () => {
  const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  assert.equal(resolveUploadMime(zip, "a.docx", docx), docx);
});

test("resolveUploadMime: 不支持的容器/无魔数二进制抛错", () => {
  assert.throws(() => resolveUploadMime(zip, "a.zip"), (err: unknown) => err instanceof FileInputError);
  assert.throws(
    () => resolveUploadMime(Buffer.from([0x00, 0xff, 0x10]), "a.bin", "image/png"),
    (err: unknown) => err instanceof FileInputError,
  );
});

// ============ 限额 ============

test("maxUploadBytes: 默认 20MB，可按环境变量调整", () => {
  const original = process.env.MAX_UPLOAD_MB;
  try {
    delete process.env.MAX_UPLOAD_MB;
    assert.equal(maxUploadBytes(), 20 * 1024 * 1024);
    process.env.MAX_UPLOAD_MB = "5";
    assert.equal(maxUploadBytes(), 5 * 1024 * 1024);
    process.env.MAX_UPLOAD_MB = "0";
    assert.equal(maxUploadBytes(), 20 * 1024 * 1024);
  } finally {
    if (original === undefined) delete process.env.MAX_UPLOAD_MB;
    else process.env.MAX_UPLOAD_MB = original;
  }
});

// ============ 配额 ============

test("fileQuotaLimits: 默认值，0 表示不限", () => {
  const keys = ["FILE_QUOTA_MB_PER_OWNER", "FILE_QUOTA_COUNT_PER_OWNER", "FILE_QUOTA_TOTAL_MB"] as const;
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    const limits = fileQuotaLimits();
    assert.equal(limits.ownerBytes, 1024 * 1024 * 1024);
    assert.equal(limits.ownerCount, 500);
    assert.equal(limits.totalBytes, 10240 * 1024 * 1024);

    process.env.FILE_QUOTA_MB_PER_OWNER = "64";
    process.env.FILE_QUOTA_COUNT_PER_OWNER = "20";
    process.env.FILE_QUOTA_TOTAL_MB = "0";
    assert.equal(fileQuotaLimits().ownerBytes, 64 * 1024 * 1024);
    assert.equal(fileQuotaLimits().ownerCount, 20);
    assert.equal(fileQuotaLimits().totalBytes, 0);
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test("FileQuotaError: 413 且可被 FileInputError 捕获", () => {
  const err = new FileQuotaError("配额超限");
  assert.equal(err.status, 413);
  assert.ok(err instanceof FileInputError);
  assert.equal(err.name, "FileQuotaError");
});

test("formatMb: 小值保留一位小数，大值取整", () => {
  assert.equal(formatMb(1024 * 1024), "1MB");
  assert.equal(formatMb(1.5 * 1024 * 1024), "1.5MB");
  assert.equal(formatMb(1024 * 1024 * 1024), "1024MB");
});
