# pgvector 实库启用验证（上线前检查）

- 检查时间：2026-12-03
- 目标库：`postgresql://agent_app@192.168.196.1:5432/agent_platform`（PostgreSQL 18.6，Windows x64）
- 迁移脚本：`app/migrations/optional/044_kernel_pgvector.sql`
- 原始日志：[pgvector-migration-attempt.log](./pgvector-migration-attempt.log)、[pgvector-runtime-check.log](./pgvector-runtime-check.log)

## 结论

1. **目标机当前不可用 pgvector**：`pg_available_extensions` 中没有 `vector`，`pg_extension` 只有 `plpgsql`，`pg_type` 中也没有 `vector` 类型。
2. 按 044 迁移实测启用失败：`CREATE EXTENSION IF NOT EXISTS vector` 报
   `extension "vector" is not available`（exit 3）。已用 `ON_ERROR_STOP=1` 执行，**未产生部分 DDL**：`embedding_vec` 列 0 个、`idx_knowledge_chunks_vec`/`idx_kernel_memories_vec` 索引 0 个、`vector` 扩展 0 个。
3. 当前账号 `agent_app` 不是 superuser（`rolsuper=f`）。目标机即使安装了 pgvector，`CREATE EXTENSION` 仍需由 superuser 执行，或由 DBA 预先建好扩展；`agent_app` 不能自行启用。
4. **现有 `REAL[]` + 应用侧余弦路径未受影响**，实库跑通：向量检索命中分数 1.0 / 0.6（与构造的余弦一致），`mode=vector`、`degraded=false`。
5. **嵌入缺失时降级正确**：去掉 `EMBEDDING_MODEL` 后 `hybrid` 自动降级为 `keyword`，`degraded=true`，仍返回关键词命中。
6. 验证后数据库恢复到默认状态（仅保留按设计不可删除的审计记录，见下）。

## 一、扩展可用性证据

```text
PostgreSQL 18.6 on x86_64-windows, compiled by msvc-19.44.35228, 64-bit

-- pg_available_extensions 共 62 条，包含 plpgsql/amcheck/bloom/...，不含 vector
-- pg_extension
plpgsql

-- pg_type 中 vector 类型数量
0

-- 当前账号
agent_app | is_super = f
```

## 二、执行 044 迁移

命令：

```powershell
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f app/migrations/optional/044_kernel_pgvector.sql
```

实际输出（原始日志见 [pgvector-migration-attempt.log](./pgvector-migration-attempt.log)）：

```text
psql:app/migrations/optional/044_kernel_pgvector.sql:18: 错误:  extension "vector" is not available
提示:  The extension must first be installed on the system where PostgreSQL is running.
EXIT=3
```

失败位置是脚本第 18 行的 `CREATE EXTENSION`，`ON_ERROR_STOP=1` 保证其后的 `ALTER TABLE` / `CREATE INDEX` 未执行。迁移后复核：

```text
embedding_vec_cols = 0
vec_indexes        = 0
vec_ext            = 0
vector_type        = 0
```

迁移前基线（确认原有列未被改名/移除）：

```text
kernel_knowledge_chunks | embedding | ARRAY | _float4
kernel_memories         | embedding | ARRAY | _float4
```

## 三、REAL[] 向量检索与降级实测

验证脚本使用临时租户 `t-vec-check`（与业务数据隔离），插入 1 个知识库、1 个文档、2 个 768 维分块：

- 分块 A 向量：第 0 维为 1，其余 0；
- 分块 B 向量：第 0 维 0.6、第 1 维 0.8；
- 本地启动 OpenAI 兼容 embeddings 桩，查询向量返回与 A 同向。

结果（[pgvector-runtime-check.log](./pgvector-runtime-check.log)）：

```json
{
  "fixture_embedding": { "embedding_dim": 768, "n": 768 },
  "vector_search": {
    "mode": "vector",
    "degraded": false,
    "hits": [
      { "chunk_id": "kchunk_veccheck_a", "score": 1 },
      { "chunk_id": "kchunk_veccheck_b", "score": 0.6 }
    ]
  },
  "hybrid_without_embedding": {
    "mode": "keyword",
    "degraded": true,
    "hits": [ { "chunk_id": "kchunk_veccheck_a", "score": 1 } ]
  },
  "retrieval_queries_audit": [
    { "mode": "vector",  "degraded": false, "hits": 2 },
    { "mode": "keyword", "degraded": true,  "hits": 1 }
  ],
  "kernel_audit_events": [
    { "action": "retrieval.query", "result": "success", "payload": { "mode": "vector",  "degraded": false, "hits": 2 } },
    { "action": "retrieval.query", "result": "success", "payload": { "mode": "keyword", "degraded": true,  "hits": 1 } }
  ]
}
```

说明：

- 检索确实从 `kernel_knowledge_chunks.embedding`（REAL[]）取回 768 维向量，并在应用侧 `cosineSimilarity` 打分；分数与预期完全一致。
- 未配置 `EMBEDDING_MODEL` 时 `embedTexts()` 返回 null，`search()` 置 `degraded=true` 并回退 `keyword`，关键词命中正常。
- 两条检索审计分别落到 `kernel_retrieval_queries` 与 `kernel_audit_events`（action=`retrieval.query`）。

## 四、库恢复情况

验证脚本自动删除临时租户下的知识库、文档、分块与 `kernel_retrieval_queries` 记录；复核计数均为 0：

```text
kb=0 doc=0 chunk=0 rq=0 kae=2
embedding_vec_cols=0
vec_ext=0
```

`kernel_audit_events` 中保留 2 条 `t-vec-check` 的 `retrieval.query`。该表是 append-only 哈希链账本（数据库 RULE 禁止 UPDATE/DELETE），属于设计内留痕，不作为残留数据处理。

## 五、上线建议（仅结论，不改业务代码）

- 若要在目标机启用 pgvector：先由 DBA 在 PostgreSQL 服务器安装 `vector` 扩展（`share/extension` 下需有 `vector.control` 等文件），再由 superuser 执行 `CREATE EXTENSION vector`；随后用 superuser 执行 044（或由 DBA 完成 DDL）。
- 在扩展未就绪前，保持默认的 `REAL[] + 应用侧余弦` 即可，本次验证未发现该路径受 044 失败影响。
- 044 依赖多条 DDL，执行时必须保留 `-v ON_ERROR_STOP=1`，避免 `CREATE EXTENSION` 失败后继续建列造成半成品状态。
