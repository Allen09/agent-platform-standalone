# 场景包验证证据：analytics / device / batch-sim

- 日期：2026-12-03
- 迁移：`app/migrations/049_scn_verification_packs.sql`（接在 047/048 之后）
- 用例脚本：`app/scripts/verify-scenario-packs.ts`
- 原始输出：[verification-output.json](./verification-output.json)

## 复现方式

```powershell
cd app
pnpm db:init
node --env-file=.env --import tsx ./scripts/verify-scenario-packs.ts
```

脚本内置断言，任一结论不成立会以非 0 退出；输出为 JSON（含每次运行的 instance/batch/approval id）。

## 1. `analytics.insight`（B 形态 + 数据集治理）

**结论：行过滤与扫描预算均真实生效。**

- 查询走 `ctx.datasets.query`，SQL 不写租户条件；内核审计中的实际 SQL 已注入：
  `AND scn_analytics_insight_orders.tenant_id = $1`。
- 种子数据含 `t-default` 与 `t-other` 两个租户。运行结果只返回 3 个区域：
  `east=150000`、`north=30000`、`west=70000`，合计 `250000` 分；
  `t-other` 的 `999999` 分未出现。
- 问答题作答：`按租户隔离后共 3 个区域，销售额合计 250000 分（east=150000，north=30000，west=70000）`。
- 扫描预算探针数据集上限 64 字节，查询被拒绝：
  `budget_blocked=true`、`error_code=DATASET_BUDGET_EXCEEDED`；
  `kernel_query_audit` 中存在 `analytics.scan_probe` 的 `decision=denied` 审计。
- 准入：`kernel_scenario_registry` 中 `analytics.insight@1.0.0` 状态 `active`，声明形态 B。

## 2. `device.ops`（D 形态事件反应 + F 批量清扫）

**结论：平台内模拟信号可驱动反应；不停机改负载动作进入审批；批量清扫部分成功并转人工待办。**

- 事件源为平台表 `scn_device_ops_signals`（验证脚本写入两条 pending 模拟信号，不接 MES）。
- `adjust_load / critical`：未直接执行，实例停在 `awaiting_approval`，生成审批单
  `设备 press-01 调整负载（不停机动作），请审批`（`status=pending`）。
- `collect_diagnostics / low`：自动执行，信号状态 `applied`，动作留痕
  `device.ops.collect_diagnostics`。
- 批量清扫（`mode=batch_sweep`）：2 条输入，1 成功 1 失败；失败条目
  `clean-bad-1` 生成人工待办审批单，实例保持 `waiting_approval`。
- 准入：`device.ops@1.0.0` 状态 `active`，声明 D + F 双形态。

## 3. `batch.sim`（F 形态批量仿真）

**结论：500 条跑出部分成功；5 条失败全部进入人工待办，且审批单保持 pending。**

- 批次结果：`batch_status=partial`，`total_items=500`，`succeeded=495`，`failed=5`。
- 失败条目为确定性规则命中：`sim-99`、`sim-199`、`sim-299`、`sim-399`、`sim-499`
  （`SIMULATED_FAULT`）。
- 每条失败都在 `kernel_approvals` 打开一条 pending 审批（5 条），并写入
  `scn_batch_sim_todos`（5 行）。
- 对外实例状态为 `waiting_approval`（在途），避免关单级联取消人工待办；
  批次真实结果通过 `batch_status=partial` 保留。
- 准入：`batch.sim@1.0.0` 状态 `active`，声明形态 F。

## 备注

- 验证脚本退出码 0（所有断言通过）。
- `pnpm ts-check` 通过。
- `pnpm test`：448 pass / 0 fail（完整输出见 [test-full.txt](./test-full.txt)）。
- 数据集按平台默认租户 `t-default` 发布；`analytics.insight` 在自己的 `ensureDefinitions`
  中幂等发布（已存在则不升版），manifest 绑定 `version=1`。
- 三个包均未修改既有场景（canvas / expense）的业务语义；表前缀分别为
  `scn_analytics_insight_*`、`scn_device_ops_*`、`scn_batch_sim_*`。
