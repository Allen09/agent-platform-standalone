# K1 实现决策记录（与设计方案不一致处）

本文件只记录 K1 落地时「方案说不通 / 与现有代码冲突」的点和替代做法，供评审与后续期次对齐。
方案原文：`../../../../画布工作流演进为后台治理层-设计方案.md`。

## 1. 场景表前缀与方案示例冲突

方案示例用 `scn_expense_claims`，但准入规则是 `scn_<key>_*`，而 key 为 `expense.reimburse`。
**替代**：key 中的 `.` 统一替换为 `_`，实际表名 `scn_expense_reimburse_claims`（迁移 014）。

## 2. PostgreSQL 保留字 `window`

`kernel_quota_policies.window` 无法建表（`WINDOW` 是保留字）。
**替代**：列名改为 `window_kind`，配额 API 的对外契约不变。

## 3. 方案 §7「场景/形态不得直接写内核表」与超时扫描的冲突

审批超时扫描必须读取 `kernel_approvals`，无法只通过 `ctx` 完成。
**替代**：划清边界——**场景层**仍只能通过 `ctx`；**形态层（`app/src/shapes/*`）**允许直接 SQL 读取/收敛内核表。
形态层是内核与场景之间的适配层，不属于业务场景。

## 4. 形态 E 的驱动方式

方案描述「形态 E 由场景 handler 驱动」，但本期要求「审批是形态 A 上的等待态」。
**替代**：形态 A 适配器检测到 `waiting_human` 后自动调用内核 `approval.open`，审批单成为 A 的等待态；
场景只提供 `approval_handler` 做业务收敛，不参与控制流。

## 5. 审批超时：只扫库 → 队列 + 扫库双路径

方案只描述按 deadline 扫描。**替代**：审批开启时同时入队 `approval.timeout`（可重试、可观测），
调度器每 tick 先消费队列，再用 `deadline_at <= NOW()` 兜底扫描；两条路径最终都经 CAS 收敛，
后到者得到 `APPROVAL_NOT_PENDING`，计为 skipped。

## 6. `teams.owner_id` 的语义

`owner_id`（012 迁移）实际是「创建者」，不是组织负责人。
**替代**：负责人解析顺序为 `teams.config->>'manager_user_id'` → `teams.owner_id` → 最早创建的启用 admin。
真实部门树接入时只改 `identity.managerOf / orgSubtree`，契约不变。

## 7. append-only 的实现方式

迁移执行器（`scripts/db-init.mjs`）不支持 `$$` 函数体，无法建触发器函数。
**替代**：`CREATE RULE ... ON UPDATE/DELETE ... DO INSTEAD NOTHING`，并在每次重放前 `DROP RULE IF EXISTS` 保证幂等。
应用层无修改入口；E2E 已验证 UPDATE 影响 0 行、哈希链仍通过。

## 8. K1 未建的表 / 未接的能力（明确扩展位）

- `kernel_audit_anchors`（外部锚定）：K2 接对象存储/时间戳服务时再加。
- 策略表（`policy_defs` / `policy_rules`）：K2 从 manifest 迁到库表，`PolicyApi.evaluate` 签名不变。
- `shape_a_checkpoints`：K1 复用引擎现有 run 记录；断点续跑在 K2 引入。
- `compensation` 能力：K1 声明即被准入拒绝（`CAPABILITY_UNAVAILABLE`），K3 随形态 C 落地。
- 形态 B/C/D/F：准入期明确拒绝（`SHAPE_NOT_AVAILABLE`），K2/K3 按方案开放。

## 9. 十个组件的 K1 状态与接入时点

| 组件 | K1 状态 | 本期用途 | 后续接入时点 |
| --- | --- | --- | --- |
| identity（身份与组织） | 可用，单层组织 | 审批人解析、org 归属 | K2 接真实部门树：只改 `orgSubtree/managerOf` |
| authz | 可用 | 场景动作/资源类型、org 只读范围、viewer 禁写 | K2 加资源级 ACL 表 |
| policy | 可用（manifest 内规则） | 报销金额规则 | K2 规则迁库表，`evaluate` 签名不变 |
| audit | 可用（哈希链 + 双写） | 全部内核动作 | K2 接外部锚定 `kernel_audit_anchors` |
| jobs（队列） | 可用 | 审批超时任务 | K2 接重试退避策略与死信告警 |
| compensation | **未实现**（声明即拒绝） | — | K3 随形态 C（长事务 Saga）落地 |
| sandbox | 可用（包装 `executeCode`） | 本期无场景使用 | K2 形态 B 的代码执行接入 |
| quota | 可用（预扣式） | 每用户每日 50 次 | K2 加组织/场景维度与告警 |
| cache | 可用（带 authz_scope） | 本期无场景使用 | K2 数据分析类场景接入 |
| observability | 可用（事件表 trace） | 形态入口/步骤 span | K2 接指标聚合 `kernel_metric_registry` |

## 10. 审批接口不新增平行路由

现有 `POST /api/v1/workflows/runs/{runId}/approve` 同时服务旧画布与内核审批：
先按 `(run_id, node_id)` 查 `kernel_approvals`，命中走形态 E，否则走旧路径并补齐授权。
好处是前端无需一次性切换，符合「新旧双路径」约束。
