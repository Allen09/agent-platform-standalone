# 数据源非网络 provider（manual / workflow）网络配置不生效 — 实现报告

日期：2026-11-06　范围：数据源管理页（`/mechanism-data-sources`）＋后端数据源适配层与 `/test` 接口

## 1. 结论

- `manual` / `workflow` 属于“不发起网络请求”的 provider：管理页登记/编辑弹窗中，网络类字段改为**显示但不可编辑（disabled）**，并在字段组上方给出统一提示：「该类型不发起网络请求，以下网络配置不生效。」
- 名称、provider、描述、启停、`workflow` 的 `field_mapping` 仍可编辑。
- 保存时后端按 provider 归一：`manual` / `workflow` 的网络类字段一律落默认值（不因缺 `base_url` 报错）；`http` 行为完全不变。
- 「测试」对 `manual` / `workflow` 返回 HTTP 200 + `ok:false` + `error_code=NO_NETWORK_PROVIDER`，前端以信息级 toast 展示明确说明，不再伪造「连接成功」。

## 2. 改动文件

| 文件 | 改动 |
| --- | --- |
| [data-sources.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-sources.ts) | 新增 `isNonNetworkProvider` / `normalizeDataSourceNetworkFields` / `noNetworkProviderTestResult`；`validateDataSourceConfig` 对 manual/workflow 跳过 `auth_ref` 等网络校验；`createDataSource` / `updateDataSource` 入库前归一；`testDataSource` 提前返回 `NO_NETWORK_PROVIDER`（不再发起请求） |
| [page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-data-sources/page.tsx) | 弹窗中网络类字段始终渲染，manual/workflow 时 `disabled` + 统一提示 + 占位文字「该类型不适用」；切换 provider 采用**清空**策略；编辑非网络数据源时网络字段不展示历史残留；「测试」对 `NO_NETWORK_PROVIDER` 用 `toast.info` 展示说明 |
| [data-sources.test.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-sources.test.ts) | 新增 3 条单测：网络字段归一、manual/workflow 跳过校验 vs http 仍要求 `base_url`、`/test` 返回 `NO_NETWORK_PROVIDER` |

注：`health_path` 在 `mechanism_data_sources` 表中并不存在（数据源层面没有该字段），本次未新增列（遵守“不加 DDL”），因此矩阵中不涉及。

## 3. 字段 × provider 可用性矩阵

图例：✅ 可编辑且生效；🚫 界面禁用 / 后端忽略并落默认值；— 不显示/不适用。

| 字段 | manual | workflow | http | mes_l1 / realtime_db（仅注册位） |
| --- | --- | --- | --- | --- |
| 名称 | ✅ | ✅ | ✅ | ✅ |
| provider | ✅ | ✅ | ✅ | ✅ |
| 描述 | ✅ | ✅ | ✅ | ✅ |
| 启用/停用 | ✅ | ✅ | ✅ | ✅ |
| `base_url` | 🚫（null） | 🚫（null） | ✅ 必填、http/https | 可编辑（行为未改） |
| `method` | 🚫（GET） | 🚫（GET） | ✅ GET/POST | 可编辑 |
| `path_template` | 🚫（null） | 🚫（null） | ✅ | 可编辑 |
| `timeout_ms` | 🚫（5000） | 🚫（5000） | ✅ 1~120000 | 可编辑 |
| `max_retries` | 🚫（0） | 🚫（0） | ✅ | 可编辑 |
| `auth_type` | 🚫（none） | 🚫（none） | ✅ none/bearer/header | 可编辑 |
| `auth_ref` | 🚫（null） | 🚫（null） | ✅ 仅 `env:/secret:/envvar:` | 可编辑 |
| `field_mapping` | —（不显示，接口传了也不报错、保存语义不变） | ✅ 节点上下文路径 | ✅ 响应体点路径 | —（不显示） |
| `health_path` | — | — | — | —（表中无此列） |

说明：
- `manual` / `workflow` 的默认值写入库，避免“填了却不生效”的残留配置；`http` 保持原样。
- `mes_l1` / `realtime_db` 仅注册位（调用即 `NOT_IMPLEMENTED`），本次未把它们纳入置灰范围，行为与之前一致。

## 4. `/test` 新返回约定

`POST /api/v1/mechanism-data-sources/{id}/test`

`manual` / `workflow`（HTTP 200，业务 code 0）：

```json
{
  "code": 0,
  "msg": "success",
  "data": {
    "ok": false,
    "provider": "manual",
    "error_code": "NO_NETWORK_PROVIDER",
    "error": "该类型不发起网络请求，请改在模型试算或工作流节点中验证",
    "values": {},
    "raw_response": null,
    "latency_ms": 0
  }
}
```

- 不发起任何网络请求，不伪造「连接成功」；前端按 `error_code` 用信息级 toast 展示 `error`。
- 写库语义沿用现有约定（与真实失败一致）：`status='unhealthy'`、`last_checked_at=now()`、`last_error=说明文案`、`updated_at=now()`。即“该类型不可做连通性测试”会以失败态留痕，但不改变 `http` 的 healthy/unhealthy 判定逻辑。
- `http` 失败仍返回原有 `error_code`（`HTTP_ERROR` / `TIMEOUT` / `MISSING_FIELD` 等）与原有 `status`/`last_error` 写库行为。

## 5. 验证结果

### 5.1 单测与类型检查

- `pnpm ts-check`：通过（无错误输出）。
- `pnpm test`：**218 项全绿**（新增 3 项：网络字段归一、校验跳过/`base_url` 必填、`NO_NETWORK_PROVIDER` 返回）。

### 5.2 E2E（真实点击，standalone 3102 + 本地 mock 18081）

4 项全部通过（17.3s）：

1. 新建 `manual`：`base_url`/路径模板/超时/重试/auth_ref 全部 `disabled`，方法/认证方式下拉 `disabled`，provider 下拉可改；切到 `http` 后全部恢复可编辑且提示消失；已填 `base_url`/路径模板在切回 `manual` 后被清空；保存成功。
2. 保存后接口回读：`provider=manual`、`base_url=null`、`path_template=null`、`auth_ref=null`、`method=GET`、`auth_type=none`、`timeout_ms=5000`、`max_retries=0`（证明忽略网络字段）。
3. 新建 `workflow`：网络字段 `disabled`，`field_mapping` 可编辑并成功保存；再次进入编辑页正常打开、映射回显为 `{"temperature": "start_1.temperature"}`，可改为 `{"temperature": "start_1.temperature", "heat_loss_coef": "start_1.ratio"}` 并保存成功（回归“已有 workflow 数据源编辑页可正常打开且 field_mapping 可改”）。
4. 「测试」：manual 与 workflow 接口均返回 `HTTP 200 / ok:false / error_code=NO_NETWORK_PROVIDER`，界面出现说明文案。

### 5.3 回归（http 数据源 + 试算，本地 mock）

- 界面登记 http 数据源：`base_url=http://127.0.0.1:18081`，`path_template=/datasource/bof`，映射 `{"temperature":"data.T_in","heat_loss_coef":"data.ratio"}`。
- 「测试」按钮 → `连接成功`；`/test` 返回实测数值：`temperature=1650`，`heat_loss_coef=0.06`。
- BOF 模型（`mm_mw03dfqs001ad3`，v1）选择该数据源试算：输出 **1551**（1650 × (1 − 0.06)），与既有回归值一致。

### 5.4 构建与运行

- `pnpm build:standalone` 成功（先清理 `.next/standalone` 下 ReparsePoint 链接、停掉占用进程后重建）。
- 重启 3000：单实例（仅 1 个监听进程），`app/logs/standalone.out.log` 显示 `✓ Ready in 260ms`、`[scheduler] started`；`app/logs/standalone.err.log` 大小为 **0**；`GET /mechanism-data-sources` 返回 **200**。

## 6. 截图（绝对路径）

- [ui-ds-manual-disabled-fields.png](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-manual-disabled-fields.png) — manual 弹窗：网络字段置灰 + 统一提示 + 字段映射不显示
- [ui-ds-workflow-disabled-fields.png](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-disabled-fields.png) — workflow 弹窗：网络字段置灰，字段映射可编辑并已填写
- [ui-ds-test-nonnectwork.png](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-test-nonnectwork.png) — 点「测试」后出现的明确说明（不伪造连接成功）

## 7. 临时数据清理

- E2E 创建的 3 个临时数据源（`E2E-DS-NONET-M/W/H-*`）及关联 `mechanism_model_invocations` 已删除；复查 `LIKE 'E2E-DS-NONET-%'` 结果为 0，数据源总数回到 16，无模型/工作流新增。
- 临时 E2E spec 与临时核查脚本已删除；仅保留截图。

## 8. 剩余风险与建议

1. **历史数据残留**：此前已保存的 manual/workflow 数据源若已写入 `base_url`/`auth_ref` 等，库中字段仍存在（未做 DDL/数据迁移）。运行期本就不读取，无功能影响；界面编辑时这些值会被清空展示，保存后自动归一为默认值。如需彻底清库，可执行一次性 `UPDATE mechanism_data_sources SET base_url=NULL, path_template=NULL, auth_ref=NULL, method='GET', auth_type='none', timeout_ms=5000, max_retries=0 WHERE provider IN ('manual','workflow')`（本次未执行）。
2. **`status` 语义**：manual/workflow 点「测试」后按现有约定写入 `status='unhealthy'` + `last_error=说明`。这是“不可做连通性测试”的留痕，不是故障；若后续有监控/告警依赖该字段，需要在消费侧识别 `NO_NETWORK_PROVIDER` 或改为不写库。
3. **清空策略的副作用**：切换 provider 会清空已填网络值（如 http → manual → http 需重填）；保存 manual/workflow 时也会把旧网络配置归一为默认值，属预期行为。
4. **manual 的 `field_mapping`**：接口层仍允许传入（保持既有保存语义），界面不展示；本次未强制清空库中该值。
5. **mes_l1 / realtime_db**：仍显示并允许编辑网络类字段（未纳入本次置灰范围），因为它们未来可能依赖网络配置；当前调用会直接 `NOT_IMPLEMENTED`。
6. **E2E 常态化**：本次为临时 spec，跑完已删除；后续若需要防回归，建议将该用例纳入 `app/e2e/` 常驻。
