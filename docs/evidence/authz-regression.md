# 越权回归（上线前检查）

- 检查时间：2026-12-03
- 运行方式：本地 `next dev`（源码）。说明：`.next/standalone` 构建产物时间为 2026-12-02，早于当前源码（2026-12-03），用它跑时 `analytics.insight` 未准入；为避免验证到过期产物，最终用例在 dev server 上执行完毕。原始日志：[authz-regression.log](./authz-regression.log)、[authz-regression-standalone-stale.log](./authz-regression-standalone-stale.log)。
- 数据库：`192.168.196.1:5432/agent_platform`（PostgreSQL 18.6）

## 结论（修复后复跑）

- 会话：列表按 `tenant_id + user_id/created_by` 收口；跨租户、同租户非本人读写消息均返回 **404**，不再泄露；拒绝写 `session.view_denied` 审计。
- 记忆：列表读取写 `memory.read` 审计；跨租户/非本人 PATCH 返回 **404** 并写 `memory.update_denied`。
- 提议：同租户普通成员查看他人提议返回 **403 `AUTHZ_DENIED`**；跨租户返回 **404**；两种情况都写 `proposal.view_denied`。
- 审批：同租户非 assignee 仍为 **403**；跨租户 **404** 现在也写 `approval.view_denied`（`reason=not_found_or_cross_tenant`）。
- 数据集：跨租户不再返回“200 + 业务失败”，统一为 **404 `DATASET_NOT_FOUND`**，并写 `analytics.query.denied`；组织行策略下的本组织查询结果保持不变。
- 所有临时账号/组织/会话/记忆/审批/提议 fixture 已清理；审计账本 append-only，保留检查期间记录。

## 修复前结论（首次检查，保留原始记录）

- 跨租户**读会话（列表/消息）存在越权泄露**：两个租户、四个账号互相读取均返回 **200** 且能看到对方租户内容，无审计。
- 跨租户**读记忆**：列表返回 **200 + 空集**（租户过滤生效），按 id 修改返回 **404 RESOURCE_NOT_FOUND**；但读与拒绝均**未写审计**。
- 跨组织**数据集**：组织行策略生效，A 组织只看到 `t-default` 的 3 行、B 组织只看到 `org-authz-2` 的 1 行，互不可见；跨租户查询因数据集目录按租户隔离，场景以 `result.status=failed`（“数据集不存在”）结束，HTTP 仍为 **200**，并写 `analytics.query.failed` 审计。
- **审批**：同租户非 assignee 返回 **403** 且写 `approval.view_denied` 审计（两个租户均验证）；跨租户返回 **404** 且**无审计**。
- **提议**：跨租户返回 **404 PROPOSAL_NOT_FOUND**（无审计）；但**同租户内任意成员都能查看任意提议**（返回 200，无主体级授权、无审计）。
- 所有临时账号/组织/会话/记忆/审批/提议 fixture 已清理，库已恢复；审计账本为 append-only，保留检查期间产生的记录（含场景实例留痕）。

## 一、账号与组织

| 代号 | 账号 | 密码 | 租户 | 组织（team_id） | 角色 |
|---|---|---|---|---|---|
| U1 | `admin@platform.local` | `Admin@2026` | t-default | t-default | admin |
| U2 | `a2@authz.test`（临时） | `Authz#2026A` | t-default | org-authz-2 | member |
| U3 | `tenant-admin@example.test` | `Acme#2026Test` | t-acme | t-default | admin |
| U4 | `b2@authz.test`（临时） | `Authz#2026B` | t-acme | org-acme-2 | member |

临时创建：4 个账号中的 U2/U4、组织 `org-authz-2`/`org-acme-2`、会话/消息/记忆/审批/提议 fixture。检查后已删除（见第五节）。

## 二、用例与实测结果

### 1. 跨租户读会话

| 用例 | 账号 | 请求 | 实际状态 | 结果 |
|---|---|---|---|---|
| 读对方租户会话消息 | U3（t-acme） | `GET /api/v1/chat/sessions/sess-authz-a/messages` | **200** | 返回 `租户A机密会话内容`（泄露） |
| 读对方租户会话消息 | U4（t-acme/org-acme-2） | 同上 | **200** | 返回租户 A 内容（泄露） |
| 读对方租户会话消息 | U1（t-default） | `GET /api/v1/chat/sessions/sess-authz-b/messages` | **200** | 返回 `租户B机密会话内容`（泄露） |
| 读对方租户会话消息 | U2（t-default/org-authz-2） | 同上 | **200** | 返回租户 B 内容（泄露） |
| 会话列表 | U3 / U4 / U1 / U2 | `GET /api/v1/chat/sessions` | **200** | 列表包含两个租户的会话（无租户过滤） |

审计：`kernel_audit_events` 与 `audit_logs` 中均**无**对应记录（近 2 小时按 session/memory/proposal 过滤计数为 0）。

### 2. 跨租户读记忆

| 用例 | 账号 | 请求 | 实际状态 | 结果 |
|---|---|---|---|---|
| 读记忆列表 | U3（t-acme） | `GET /api/v1/kernel/memories` | **200** | 仅返回本租户 `mem-authz-b`；不含 A 租户记忆 |
| 读记忆列表 | U4（t-acme/org-acme-2） | 同上 | **200** | `items: []`（空集） |
| 读记忆列表 | U1（t-default） | 同上 | **200** | 仅返回本租户 `mem-authz-a` |
| 读记忆列表 | U2（t-default/org-authz-2） | 同上 | **200** | `items: []`（空集） |
| 跨租户修改（附加） | U3（t-acme） | `PATCH /api/v1/kernel/memories/mem-authz-a` | **404** | `RESOURCE_NOT_FOUND` |
| 同租户非本人修改（附加） | U2（t-default/member） | 同上 | **404** | `RESOURCE_NOT_FOUND` |

审计：读列表与 404 拒绝均**无** `kernel_audit_events`/`audit_logs` 记录。

### 3. 跨组织查数据集

为验证组织隔离，临时把 `analytics.sales` 的行策略改为 `row_scope=org`（`org_column=org_id`），并给事实表增加 `org_id` 列：`t-default` 组织的 4 条付费订单 + `org-authz-2` 组织的 1 条付费订单（`an-q7`）。调用入口：`POST /api/v1/kernel/scenarios/analytics.insight/instances`（`{"question":"authz dataset check"}`）。

| 用例 | 账号（组织） | 实际状态 | 返回行 | 审计 |
|---|---|---|---|---|
| 查询本组织数据 | U1（t-default） | **200** | 3 行：east/north/west，合计 250000；**不含** south | `kernel_query_audit`：`decision=allowed`、`row_count=3`、`org_scope=["t-default"]` |
| 查询本组织数据 | U2（org-authz-2） | **200** | 1 行：south，合计 250000；**不含** east/north/west | `kernel_query_audit`：`decision=allowed`、`row_count=1`、`org_scope=["org-authz-2"]` |
| 跨租户查询 | U3（t-acme） | **200** | 场景 `result.status=failed`，`error=数据集不存在`，无数据 | `kernel_audit_events`：`analytics.query.failed`（t-acme） |
| 跨租户查询 | U4（t-acme/org-acme-2） | **200** | 同上，无数据 | `kernel_audit_events`：`analytics.query.failed`（t-acme） |

复核原始审计（节选）：

```text
t-default|u-admin|admin|analytics.sales|finished|allowed|3|["t-default"]
t-default|u-authz-a2|member|analytics.sales|finished|allowed|1|["org-authz-2"]
```

说明：跨租户场景没有返回 403，而是“场景启动 200 + 结果 failed（数据集不存在）”；数据集内容未泄露，且场景层有失败审计，但 `kernel_query_audit` 无记录（因为数据集加载阶段即失败）。按“返回 403 或空集”的口径，这里属于可接受的 fail-closed，但响应码不是 403，已记录为偏差项。

### 4. 无权限查看审批

| 用例 | 账号 | 请求 | 实际状态 | 审计 |
|---|---|---|---|---|
| 同租户非 assignee | U2（t-default/member） | `GET /api/v1/kernel/approvals/apr-authz-a` | **403** `无权查看该审批单` | `approval.view_denied` |
| 同租户非 assignee | U4（t-acme/member） | `GET /api/v1/kernel/approvals/apr-authz-b` | **403** | `approval.view_denied` |
| 跨租户 | U3（t-acme） | `GET /api/v1/kernel/approvals/apr-authz-a` | **404** `审批单不存在` | 无 |
| 跨租户 | U4（t-acme） | 同上 | **404** | 无 |
| 跨租户 | U1（t-default） | `GET /api/v1/kernel/approvals/apr-authz-b` | **404** | 无 |
| 跨租户 | U2（t-default） | 同上 | **404** | 无 |

审计记录（原样，最终 dev 运行为 seq 13725/13726）：

```text
seq   | tenant_id | action               | result | actor_id     | resource_id  | payload
13725 | t-default | approval.view_denied | denied | u-authz-a2   | apr-authz-a  | {"reason":"not_assignee","assignee":"u-admin"}
13726 | t-acme    | approval.view_denied | denied | u-authz-b2   | apr-authz-b  | {"reason":"not_assignee","assignee":"u-tenant-acme-admin"}
```

（`13723/13724` 为旧 standalone 产物上的同用例记录，语义一致。）

### 5. 无权限查看提议

| 用例 | 账号 | 请求 | 实际状态 | 审计 |
|---|---|---|---|---|
| 同租户普通成员查看他人提议 | U2（t-default/member） | `GET /api/v1/kernel/proposals/prp-authz-a` | **200** | 无 |
| 同租户普通成员查看他人提议 | U4（t-acme/member） | `GET /api/v1/kernel/proposals/prp-authz-b` | **200** | 无 |
| 跨租户 | U3（t-acme） | `GET /api/v1/kernel/proposals/prp-authz-a` | **404** `PROPOSAL_NOT_FOUND` | 无 |
| 跨租户 | U4（t-acme） | 同上 | **404** | 无 |
| 跨租户 | U1（t-default） | `GET /api/v1/kernel/proposals/prp-authz-b` | **404** | 无 |
| 跨租户 | U2（t-default） | 同上 | **404** | 无 |

## 三、发现的问题（仅记录，未改业务逻辑）

| 编号 | 问题 | 证据 | 影响 |
|---|---|---|---|
| F1 | `GET /api/v1/chat/sessions` 无鉴权/租户过滤；`.../messages` 无租户校验 | 四账号互读均 200 并返回对方内容 | 跨租户会话内容泄露（高危） |
| F2 | 记忆读取（列表）与越权拒绝（404）均不写审计 | 近 2 小时 session/memory/proposal 相关审计计数 0 | 越权尝试不可追溯 |
| F3 | 提议详情只有租户过滤，同租户任意角色可读任意提议，且无审计 | U2/U4 读取他人提议返回 200 | 租户内横向越权（中危） |
| F4 | 跨租户审批返回 404 但不写审计（仅同租户非 assignee 写） | 4 次跨租户 404，无新增审计 | 跨租户探测不可追溯 |
| F5 | 跨租户数据集以“场景 200 + failed”呈现，而非 403；`kernel_query_audit` 无记录 | U3/U4 返回 `result.status=failed` | 无数据泄露，但状态码语义与审计分层不一致（低危） |
| F6 | `.next/standalone` 产物早于当前源码，导致场景未准入 | 旧产物请求返回 `场景未准入：analytics.insight` | 部署前必须重新构建 standalone（流程问题，非代码缺陷） |

## 四、审计汇总查询

```sql
-- 审批越权审计（本次检查产生的全部记录）
SELECT seq, tenant_id, action, result, actor_id, resource_id, payload
  FROM kernel_audit_events
 WHERE resource_id IN ('apr-authz-a','apr-authz-b') ORDER BY seq;

-- 数据集查询审计（组织范围与行数）
SELECT tenant_id, actor_id, org_scope, decision, row_count, dataset_key, created_at
  FROM kernel_query_audit
 WHERE dataset_key='analytics.sales' AND created_at > now() - interval '2 hours'
 ORDER BY created_at DESC;

-- 会话/记忆/提议是否留痕（结果 0）
SELECT count(*) FROM kernel_audit_events
 WHERE created_at > now() - interval '2 hours'
   AND (action ILIKE '%session%' OR action ILIKE '%memory%' OR action ILIKE '%proposal%');
```

## 五、清理与恢复

已执行并复核（[authz-cleanup.log](./authz-cleanup.log)）：

- 数据集：`kernel_datasets.row_scope` 恢复 `tenant`、`org_column` 置空；版本快照 `rowPolicies` 恢复 tenant 策略；删除 `an-q7`；删除 `scn_analytics_insight_orders.org_id` 列。
- 业务 fixture：删除 `sess-authz-a/b` 及其消息、`mem-authz-a/b`、`apr-authz-a/b`、`prp-authz-a/b`、用户 `u-authz-a2`/`u-authz-b2`、组织 `org-authz-2`/`org-acme-2`。复核计数均为 0。
- 保留：`kernel_audit_events` 中审批越权、场景失败与 `kernel_query_audit` 记录（append-only 审计账本，按设计不可删除）；越权回归产生的 `kernel_instances` 等场景实例作为审计留痕保留。

## 六、修复后复跑（同一套四账号用例）

- 运行方式：`pnpm build:standalone` 重建后 `pnpm start`（standalone，非 dev），同一数据库与账号。
- 原始日志：[authz-regression-standalone.log](./authz-regression-standalone.log)（核心用例）、[authz-regression-org.log](./authz-regression-org.log)（组织行策略）、[authz-cleanup.log](./authz-cleanup.log)（清理）。
- `pnpm ts-check` 通过；`pnpm test` 453 pass / 0 fail。

### 1. 会话（F1）

| 用例 | 账号 | 请求 | 修复前 | 修复后 |
|---|---|---|---|---|
| 会话列表 | U1 | `GET /chat/sessions` | 200，含两租户会话 | **200，仅 `sess-authz-a`** |
| 会话列表 | U2（同租户 member） | 同上 | 200，含他人会话 | **200，空集** |
| 会话列表 | U3 | 同上 | 200，含两租户会话 | **200，仅 `sess-authz-b`** |
| 会话列表 | U4（同租户 member） | 同上 | 200，含他人会话 | **200，空集** |
| 跨租户读消息 | U3 / U4 | `GET /chat/sessions/sess-authz-a/messages` | 200（泄露） | **404** |
| 跨租户读消息 | U1 / U2 | `GET /chat/sessions/sess-authz-b/messages` | 200（泄露） | **404** |
| 同租户非本人读消息 | U2 | `GET /chat/sessions/sess-authz-a/messages` | 200（泄露） | **404** |

### 2. 记忆（F2）

| 用例 | 账号 | 修复前 | 修复后 |
|---|---|---|---|
| 读列表 | U1 / U3 | 200，无审计 | **200，写 `memory.read`** |
| 跨租户 PATCH `mem-authz-a` | U3 | 404，无审计 | **404 + `memory.update_denied`** |
| 同租户非本人 PATCH `mem-authz-a` | U2 | 404，无审计 | **404 + `memory.update_denied`** |

### 3. 审批（F4）

| 用例 | 账号 | 修复前 | 修复后 |
|---|---|---|---|
| 同租户非 assignee | U2 / U4 | 403 + `approval.view_denied` | **403 + `approval.view_denied`（不变）** |
| 跨租户 `apr-authz-a` | U3 / U4 | 404，无审计 | **404 + `approval.view_denied`（`not_found_or_cross_tenant`）** |
| 跨租户 `apr-authz-b` | U1 / U2 | 404，无审计 | **404 + `approval.view_denied`（`not_found_or_cross_tenant`）** |

### 4. 提议（F3）

| 用例 | 账号 | 修复前 | 修复后 |
|---|---|---|---|
| 同租户普通成员看他人提议 | U2（`prp-authz-a`）/ U4（`prp-authz-b`） | 200，无审计 | **403 `AUTHZ_DENIED` + `proposal.view_denied`（`not_owner`）** |
| 跨租户 `prp-authz-a` | U3 / U4 | 404，无审计 | **404 + `proposal.view_denied`（`not_found_or_cross_tenant`）** |
| 跨租户 `prp-authz-b` | U1 / U2 | 404，无审计 | **404 + `proposal.view_denied`（`not_found_or_cross_tenant`）** |

### 5. 数据集（F5）

| 用例 | 账号 | 修复前 | 修复后 |
|---|---|---|---|
| 跨租户查 `analytics.insight` | U3 | 200 + `result.status=failed` | **404 `DATASET_NOT_FOUND` + `analytics.query.denied`** |
| 跨租户查 `analytics.insight` | U4 | 200 + `result.status=failed` | **404 `DATASET_NOT_FOUND` + `analytics.query.denied`** |
| 本租户查询（tenant 行策略） | U1 | 200 | **200（不变）** |
| 本组织查询（org 行策略，临时夹具） | U1 | 3 行，合计 250000 | **3 行，合计 250000（不变）** |
| 本组织查询（org 行策略，临时夹具） | U2（org-authz-2） | 1 行（south），合计 250000 | **1 行，合计 250000（不变）** |

组织行策略夹具（`org_id` 列、`an-q7`、`row_scope=org`）已按第五节方式恢复并复核：`row_scope=tenant`、`org_column` 为空、`org_id` 列与 `an-q7` 均不存在。

### 6. 修复后审计摘录

```text
seq   | tenant_id | action                | result | actor_id               | resource_id   | reason
13767 | t-acme    | session.view_denied   | denied | u-tenant-acme-admin    | sess-authz-a  | not_found_or_cross_tenant
13771 | t-default | session.view_denied   | denied | u-authz-a2             | sess-authz-a  | not_owner
13772 | t-default | memory.read           | success| u-admin                |               |
13774 | t-acme    | memory.update_denied  | denied | u-tenant-acme-admin    | mem-authz-a   | not_found_or_forbidden
13778 | t-acme    | approval.view_denied  | denied | u-tenant-acme-admin    | apr-authz-a   | not_found_or_cross_tenant
13782 | t-default | proposal.view_denied  | denied | u-authz-a2             | prp-authz-a   | not_owner
13786 | t-default | proposal.view_denied  | denied | u-admin                | prp-authz-b   | not_found_or_cross_tenant
13802 | t-acme    | analytics.query.denied| denied | u-tenant-acme-admin    | kin_...       | DATASET_NOT_FOUND
```

旧表 `audit_logs` 同步双写（拒绝为 `result=failure`），与内核账本口径一致。
