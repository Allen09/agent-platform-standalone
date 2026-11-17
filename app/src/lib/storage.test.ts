import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  StorageNotFoundError,
  defaultStorageKind,
  encodeS3Key,
  getStorage,
  s3Config,
} from "./storage";

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const S3_KEYS = [
  "FILE_STORAGE_KIND",
  "S3_BUCKET",
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_ACCESS_KEY_ID",
  "S3_SECRET_ACCESS_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "S3_FORCE_PATH_STYLE",
  "S3_SESSION_TOKEN",
] as const;

// ============ defaultStorageKind ============

test("defaultStorageKind: 未配置时默认 local", () => {
  const empty = Object.fromEntries(S3_KEYS.map((k) => [k, undefined]));
  withEnv(empty, () => {
    assert.equal(defaultStorageKind(), "local");
  });
});

test("defaultStorageKind: 显式 FILE_STORAGE_KIND 优先，配置 S3_BUCKET 时自动 s3", () => {
  withEnv({ FILE_STORAGE_KIND: "s3", S3_BUCKET: undefined }, () => {
    assert.equal(defaultStorageKind(), "s3");
  });
  withEnv({ FILE_STORAGE_KIND: undefined, S3_BUCKET: "bucket-a" }, () => {
    assert.equal(defaultStorageKind(), "s3");
  });
  withEnv({ FILE_STORAGE_KIND: "local", S3_BUCKET: "bucket-a" }, () => {
    assert.equal(defaultStorageKind(), "local");
  });
});

test("defaultStorageKind: 非法取值抛中文错误", () => {
  withEnv({ FILE_STORAGE_KIND: "gcs" }, () => {
    assert.throws(() => defaultStorageKind(), /FILE_STORAGE_KIND 取值非法/);
  });
});

// ============ s3Config ============

test("s3Config: 缺少桶名/密钥时报错", () => {
  withEnv({ S3_BUCKET: undefined, S3_ACCESS_KEY_ID: undefined, S3_SECRET_ACCESS_KEY: undefined, AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined }, () => {
    assert.throws(() => s3Config(), /S3_BUCKET/);
  });
  withEnv({ S3_BUCKET: "b1", S3_ACCESS_KEY_ID: "ak", S3_SECRET_ACCESS_KEY: undefined, AWS_ACCESS_KEY_ID: undefined, AWS_SECRET_ACCESS_KEY: undefined }, () => {
    assert.throws(() => s3Config(), /S3_ACCESS_KEY_ID/);
  });
});

test("s3Config: 默认端点/区域，endpoint 存在时默认 path-style", () => {
  withEnv(
    {
      S3_BUCKET: "b1",
      S3_ACCESS_KEY_ID: "ak",
      S3_SECRET_ACCESS_KEY: "sk",
      S3_ENDPOINT: undefined,
      S3_REGION: undefined,
      S3_FORCE_PATH_STYLE: undefined,
    },
    () => {
      const cfg = s3Config();
      assert.equal(cfg.endpoint, "https://s3.us-east-1.amazonaws.com");
      assert.equal(cfg.region, "us-east-1");
      assert.equal(cfg.forcePathStyle, false);
    },
  );

  withEnv({ S3_BUCKET: "b1", S3_ACCESS_KEY_ID: "ak", S3_SECRET_ACCESS_KEY: "sk", S3_ENDPOINT: "http://127.0.0.1:9000" }, () => {
    assert.equal(s3Config().forcePathStyle, true);
  });

  withEnv({ S3_BUCKET: "b1", S3_ACCESS_KEY_ID: "ak", S3_SECRET_ACCESS_KEY: "sk", S3_ENDPOINT: "http://127.0.0.1:9000", S3_FORCE_PATH_STYLE: "0" }, () => {
    assert.equal(s3Config().forcePathStyle, false);
  });

  withEnv(
    {
      S3_BUCKET: "b2",
      S3_ACCESS_KEY_ID: undefined,
      S3_SECRET_ACCESS_KEY: undefined,
      AWS_ACCESS_KEY_ID: "ak2",
      AWS_SECRET_ACCESS_KEY: "sk2",
      S3_ENDPOINT: undefined,
      S3_FORCE_PATH_STYLE: undefined,
    },
    () => {
      const cfg = s3Config();
      assert.equal(cfg.accessKeyId, "ak2");
      assert.equal(cfg.secretAccessKey, "sk2");
    },
  );
});

// ============ encodeS3Key ============

test("encodeS3Key: 保留路径分隔符并做 RFC3986 编码", () => {
  assert.equal(encodeS3Key("user/2026-10/file_abc"), "user/2026-10/file_abc");
  assert.equal(encodeS3Key("a b/c+d.txt"), "a%20b/c%2Bd.txt");
  assert.equal(encodeS3Key("中文/报告(1).pdf"), "%E4%B8%AD%E6%96%87/%E6%8A%A5%E5%91%8A%281%29.pdf");
});

// ============ 本地适配器 ============

test("local 适配器：写入/读取/存在/删除，路径穿越被拒绝", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "file-storage-test-"));
  process.env.FILE_STORAGE_DIR = dir;
  try {
    const storage = getStorage("local");
    const key = "user/2026-10/a.txt";
    await storage.put(key, Buffer.from("hello"));
    assert.equal((await storage.get(key)).toString(), "hello");
    assert.equal(await storage.exists(key), true);

    await storage.delete(key);
    assert.equal(await storage.exists(key), false);

    await assert.rejects(
      () => storage.get("user/2026-10/missing.txt"),
      (err: unknown) => err instanceof StorageNotFoundError,
    );
    await assert.rejects(() => storage.put("../escape.txt", Buffer.from("x")), /非法的存储路径/);
  } finally {
    delete process.env.FILE_STORAGE_DIR;
    await rm(dir, { recursive: true, force: true });
  }
});

test("getStorage: 未知 kind 报错", () => {
  assert.throws(() => getStorage("gcs"), /未知的存储类型/);
});
