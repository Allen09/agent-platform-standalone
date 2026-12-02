# 数据源「不适用」状态（not_applicable）— 实现报告

日期：2026-11-06　范围：`mechanism_data_sources.status` 状态值、`/test` 返回、数据源列表状态徽标

## 1. 结论

- `manual` / `workflow` 点「测试」后不再记为 `unhealthy`，改为独立状态 **`not_applicable`（不适用）**；`/test` 仍在 HTTP 200 下返回 `ok:false` + `NO_NETWORK_PROVIDER`，并新增 `status` 字段。
- 只有 `unhealthy` 视为故障；`not_applicable` 不进入故障统计/筛选，避免被当作告警。
- 列表页新增健康状态徽标：`不适用` 用中性灰，`异常` 才是告警红。
- 历史数据通过一次性 SQL 修正：实际执行，修正 1 行（`mes-l1-registered`，manual）。

## 2. 状态值最终定义

`mechanism_data_sources.status` 为 text 列、`NOT NULL DEFAULT 'unknown'`，**无 CHECK 约束**，因此新增取值**不需要 DDL**（本次未加迁移）。

| 状态值 | 含义 | 是否算故障 | 徽标（色调） |
| --- | --- | --- | --- |
| `unknown` | 从未测试 / 历史数据 | 否 | 「未知」灰色（muted） |
| `healthy` | 最近一次真实拉取成功 | 否 | 「正常」绿色 |
| `unhealthy` | 最近一次真实拉取失败（**唯一故障状态**） | 是 | 「异常」红色 |
| `not_applicable` | provider 不发起网络请求（manual / workflow），不做连通性判定 | 否 | 「不适用」中性灰 |

新增纯模块 [data-source-status.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-source-status.ts)：状态集合、文案/色调映射、`normalizeDataSourceHealthStatus`、`isDataSourceUnhealthy`（仅 `unhealthy` 返回 true），前后端可共用。

## 3. 各处适配点清单

| 位置 | 改动 |
| --- | --- |
| [data-sources.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-sources.ts) `testDataSource` | manual/workflow 分支写库改为 `status='not_applicable'`、`last_error=说明`、`last_checked_at=now()`、`updated_at=now()` |
| 同上 `noNetworkProviderTestResult` | 返回体新增 `status: 'not_applicable'` |
| 同上 成功/失败分支 | 返回体统一新增 `status: 'healthy'` / `status: 'unhealthy'`，便于前端区分 |
| [page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-data-sources/page.tsx) | `DataSourceRow` 增加 `status/last_error/last_checked_at`；新增 `DataSourceStatusBadge`（4 态文案 + 色调）；「测试」后按响应 `status` 就地更新行，无需整表刷新 |
| 同上 状态筛选 | 页面**没有**按状态筛选的下拉，故无选项需要新增（如后续增加，需用 `isDataSourceUnhealthy` 排除 `not_applicable`） |
| 同上 编辑/详情 | 弹窗与列表均**没有**数据源状态展示，无需同步文案 |
| `mes_l1` / `realtime_db` 调用路径 | 仍返回 `NOT_IMPLEMENTED`，不属于本次“不发起请求”范围，行为未改 |
| 统计/看板 | 全库检索未发现按数据源 `status` 过滤或计数的查询（数据源仅被 `/list`、`/get`、`/test`、运行时读取 `id/enabled` 使用），因此无遗漏点 |
| 工作流保存校验/引擎 | 只读取 `id`、`enabled` 等字段，未检查 `status`，无需适配 |
| [package.json](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/package.json) | `test` 脚本显式枚举用例文件，已加入 `data-source-status.test.ts` |

## 4. 历史数据处理（已执行）

一次性修正 SQL（**不是** `db:init` 迁移，不会每次重放；WHERE 条件很窄，可安全重复执行，第二次 0 行）：

```sql
UPDATE public.mechanism_data_sources
   SET status = 'not_applicable',
       updated_at = now()
 WHERE provider IN ('manual','workflow')
   AND status = 'unhealthy'
   AND last_error LIKE '%该类型不发起网络请求%';
```

执行结果：命中并修正 **1 行** —— `mes-l1-registered`（provider=manual，原 `unhealthy`，`last_error` 为「该类型不发起网络请求，请改在模型试算或工作流节点中验证」），修正后 `status=not_applicable`，`last_error` 保留说明文案。执行后状态分布：

```
http:      healthy 4 / unhealthy 8
manual:    not_applicable 1
workflow:  healthy 1
mes_l1:    unhealthy 2
```

## 5. 验证结果

### 5.1 单测与类型检查

- `pnpm ts-check`：通过。
- `pnpm test`：**221 项全绿**（新增 `data-source-status.test.ts` 3 项 + `data-sources.test.ts` 断言 `status=not_applicable`）。
- 覆盖：`/test` 返回 `not_applicable`；`isDataSourceUnhealthy('not_applicable') === false`；按故障筛选仅得到 `['unhealthy']`；徽标文案/色调（不适用=中性、异常=红色）。

### 5.2 E2E 真实点击（standalone 3102）

2 项全部通过（17.4s）：

1. manual 新建 → 点「测试」：列表徽标「不适用」显示且 class 含 `text-slate-400`（中性灰）；`/test` 响应 `ok:false / status:'not_applicable' / error_code:'NO_NETWORK_PROVIDER'`；库中 `status=not_applicable`、`last_error` 为说明文案、`last_checked_at` 非空。
2. http 数据源（`base_url=http://127.0.0.1:1` 不可达）→ 点「测试」：徽标「异常」且 class 含 `text-rose-300`（告警红）；响应 `status:'unhealthy'`；库中 `status=unhealthy`。SQL 统计两行：`unhealthy=1`、`not_applicable=1`，互不干扰。

### 5.3 构建与运行

- `pnpm build:standalone` 成功（先清理 `.next/standalone` 的 ReparsePoint 链接并停掉旧进程）。
- 重启 3000：监听进程 1 个（单实例），`standalone.err.log` 为 **0** 字节，`GET /mechanism-data-sources` 返回 **200**，`✓ Ready in 261ms`。

### 5.4 临时数据清理

- E2E 创建的 `E2E-DS-STATUS-*` 已删除，复查残留 0 行；数据源总数回到 16；临时 spec 与核查脚本已删除。

## 6. 截图（绝对路径）

- [ui-ds-status-not-applicable.png](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-status-not-applicable.png) — manual 行徽标「不适用」中性灰
- [ui-ds-status-unhealthy.png](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-status-unhealthy.png) — http 不可达行徽标「异常」红色

（上一轮的三张截图已保留在 `app/test-results/`：`ui-ds-manual-disabled-fields.png`、`ui-ds-workflow-disabled-fields.png`、`ui-ds-test-nonnectwork.png`。）

## 7. 剩余风险与建议

1. **`mes_l1` / `realtime_db`**：调用直接 `NOT_IMPLEMENTED`，此前测试会被记为 `unhealthy`（当前库中有 2 行）。它们同样“暂时不可做连通性判定”，是否也归入 `not_applicable` 需要产品确认；本次未改，以免扩大范围。
2. **响应结构变化**：`/test` 成功/失败/不适用三类响应都新增了 `status` 字段（附加字段，旧调用方不受影响）；若有外部系统解析该响应，需知会。
3. **徽标为新增展示**：列表「状态」列此前只有启停开关与启用/停用徽标，现在额外展示健康状态；历史 `unknown` 行会显示「未知」。
4. **`last_error` 保留**：`not_applicable` 行仍保留说明文案（用于徽标 hover 提示），并未清空；若希望“不适用”行不携带 error，需另行调整。
5. **无按状态筛选**：当前页面没有状态筛选控件，故未新增「不适用」选项；未来新增筛选时必须只把 `unhealthy` 计入故障。
6. **E2E 常态化**：本次为临时 spec，跑完已删除；如需长期防回归，建议将状态用例纳入 `app/e2e/` 常驻。
