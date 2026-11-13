# 容量基线说明（第三梯队 P2-10）

本文件给出单实例合理并发与工具 QPS 的取值依据，以及并发闸门/告警阈值的默认形态。
所有数字来自本机实测（脚本 `app/scripts/kernel-capacity-bench.ts`，可重跑）。

## 1. 测试条件

| 项 | 取值 |
| --- | --- |
| 运行形态 | Next.js 16 standalone，单进程（`pnpm run build:standalone` + `node scripts/start-standalone.mjs`） |
| Node | v24.19.0 |
| 数据库 | 本机 PostgreSQL（同一台机器） |
| 场景 | `expense.reimburse`（内置唯一场景） |
| 租户 | `t-default`，管理员账号 `admin@platform.local` |
| 外部依赖 | 无 LLM 调用；通知 mock 接收端关闭；无其它压测流量 |
| 测量方式 | HTTP 端到端（含鉴权 cookie），延迟为客户端 `performance.now()` 计时 |
| 数据量 | 审计账本约 6k 行，实例/任务为历次 e2e 累积量 |
| 闸门配置 | 压测前把租户场景上限清空（走默认值），并发拒绝测试临时设 `max_instances=1`、`max_tool_qps=100000` |

## 2. 实测结果（2026-11-12 09:43 UTC）

### 2.1 探针与数据库

| 指标 | 样本 | 平均 | P95 |
| --- | --- | --- | --- |
| `GET /api/v1/health/live` 顺序 | 50 | 14.43 ms | 20.85 ms |
| `GET /api/v1/health/ready` 顺序（4 项依赖） | 10 | 14.84 ms | 18.99 ms |
| `SELECT 1` 数据库往返 | 100 | 0.30 ms | 0.58 ms |

`liveness` 50 并发：总墙钟 210 ms，折算约 **238 rps**（客户端同机发起，属保守下界）。
说明单实例的探针与短查询路径余量充足，探针本身不会成为容量瓶颈。

### 2.2 场景启动与工具调用

| 指标 | 数值 |
| --- | --- |
| bounded 流程启动 5 次总耗时 | 2 198 ms |
| 单次启动平均 | 440 ms |
| 有限自主循环工具调用总数 | 25（每次启动 5 次） |
| 单租户顺序工具调用速率 | 11.4 次/秒 |

结论：单实例在「启动即执行 5 次工具调用」的负载下，顺序吞吐约 **2.3 次启动/秒**。
工具调用本身不是瓶颈（DB 往返 0.3 ms），瓶颈在实例创建、策略求值、审批落库等写路径。

### 2.3 并发闸门触顶

| 指标 | 数值 |
| --- | --- |
| 槽位占满后再启动 | HTTP **429**，错误码 `CONCURRENCY_LIMIT_EXCEEDED` |
| 拒绝延迟（20 次） | 平均 **66.75 ms**，P95 **87.23 ms** |

拒绝路径只做「advisory lock + 计数 + 审计」，没有排队等待，因此延迟与启动成功路径同量级，
不会把上游拖成超时。工具 QPS 触顶走同样的快速失败路径（返回 `TOOL_QPS_EXCEEDED`）。

## 3. 默认值与建议值

内核默认值（环境变量可覆盖）：

| 限流项 | 环境变量 | 内核默认 | 建议生产单实例 |
| --- | --- | --- | --- |
| 同时运行实例数 / 租户 / 场景 | `KERNEL_DEFAULT_MAX_CONCURRENT_INSTANCES` | 200 | 30–50 |
| 工具调用 QPS / 租户 / 场景 | `KERNEL_DEFAULT_MAX_TOOL_QPS` | 500 | 100–200 |

取值依据：

- **实例并发**：单次启动 440 ms，30 个并发运行实例意味着约 13 次启动/秒的瞬时压力；
  实测顺序启动能力约 2.3 次/秒，因此 30–50 已经留出 5–10 倍余量。
  默认 200 是「防止失控」的硬上限，不应当作容量目标。
- **工具 QPS**：单实例顺序工具调用 11.4 次/秒，500 QPS 需要约 44 个满负荷实例同时打满，
  远超单实例 30–50 并发实例的合理区间；默认 500 用于防止异常循环（例如自主循环失控），
  生产建议按实际场景收敛到 100–200。
- 两者都与业务计量配额（`kernel_quota_*`）**分表、分语义**：
  闸门拒绝返回 429 且不计费；配额拒绝仍由配额模块返回 `QUOTA_EXCEEDED`。

## 4. 告警阈值形态

容量接口 `GET /api/v1/kernel/capacity` 返回 `alerts[]`（`name/metric/current/threshold/window/breached`），
默认阈值如下（可由环境变量覆盖）：

| 告警 | 指标 | 默认阈值 | 环境变量 | 说明 |
| --- | --- | --- | --- | --- |
| `dead_letter_backlog` | `kernel_jobs.status='dead'` 数量 | ≥ 10 | `KERNEL_ALERT_DEADLETTER_BACKLOG` | 持续积压说明重试策略或下游故障 |
| `rejection_rate` | 拒绝数 /（拒绝数 + `tool.invoked`），1 小时窗 | ≥ 5% | `KERNEL_ALERT_REJECTION_RATE` | 拒绝率突增通常意味着限流过紧或异常流量 |
| `queue_depth` | `kernel_jobs` 中 queued + running | ≥ 1000 | `KERNEL_ALERT_QUEUE_DEPTH` | 队列堆积先于延迟恶化 |
| `probe_failures` | 进程启动以来 readiness 失败次数 | ≥ 1 | `KERNEL_ALERT_PROBE_FAILURES` | 任一依赖（DB/迁移/场景/队列）失败即应关注 |

`probe_failures` 是进程内计数（重启归零）；其余指标来自数据库聚合，跨重启保留。

## 5. 复现方式

```bash
cd app
pnpm db:init
pnpm run build:standalone
pnpm start
pnpm dlx tsx scripts/kernel-capacity-bench.ts
```

脚本会先清理本人租户的残留槽位与 `runs` 配额，结束后恢复上限并释放槽位，可重复执行。
