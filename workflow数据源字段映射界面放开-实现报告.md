# workflow 数据源字段映射（field_mapping）界面放开 — 实现与实测报告

> 环境：`http://127.0.0.1:3000`（Next.js standalone 生产包，单实例）
> 验证时间：2026-11-06
> 范围：仅放开 `workflow` provider 的字段映射界面配置，并补后端形状校验；运行时语义保持不变。
> 约束：无 DDL、无 git commit；临时数据源/模型/工作流/调用记录已清理。
> 注：上一轮走查报告记录的「workflow 数据源 field_mapping 界面不可配」缺口，已在本轮修复。

---

## 一、改动文件

| 文件 | 改动 |
|---|---|
| `app/src/app/mechanism-data-sources/page.tsx` | 登记/编辑对话框：`字段映射` 在 `http` **与** `workflow` 下显示；按类型给出标签与说明文案；`manual` 显示「不使用字段映射」说明且不渲染输入框；保存前增加「合法 JSON + 字符串→字符串对象」校验，失败弹 toast 且不提交 |
| `app/src/lib/data-sources.ts` | 抽出 `validateFieldMapping(mapping, pathLabel)`；`http` 沿用并复用该校验；`workflow` 新增同样的形状校验；`manual` 忽略该字段（不报错、保存行为不变） |
| `app/src/lib/data-sources.test.ts` | 新增单测：workflow 合法/空映射通过；非对象/数组/null/空值/非字符串值被拒；manual 传 mapping 不报错 |

---

## 二、按 provider 的显示与文案矩阵

| provider | 字段映射输入框 | 标签文案 | 说明文案 | 校验 |
|---|---|---|---|---|
| `manual` | **不显示** | — | `manual 不使用字段映射，变量值由调用方或试算面板的「数据源自带值」提供。` | 忽略（传了也不报错） |
| `http` | 显示 | `字段映射（JSON：变量编码 → 响应体点路径）` | `从响应体按点路径取值，如 data.T_in。` | 合法 JSON + 对象 + 值为非空字符串 |
| `workflow` | 显示 | `字段映射（JSON：变量编码 → 节点上下文路径）` | `从工作流节点上下文按路径取值，如 start_1.temperature；不配置则按变量编码同名取值。` | 同 http |

placeholder：

- http：`{"temperature": "data.T_in"}`
- workflow：`{"temperature": "start_1.temperature"}`

---

## 三、校验规则

### 前端（保存前）

1. `JSON.parse` 失败 → toast **「字段映射必须是合法 JSON」**，对话框保持打开、不提交；
2. 解析结果不是对象或为数组 → toast **「字段映射必须是「变量编码 → 路径」的 JSON 对象」**；
3. 任一条目 key 为空或 value 不是非空字符串 → toast **「字段映射条目非法：<key>」**。

以上仅对 `http` / `workflow` 生效；`manual` 保持原行为（不校验、输入框不出现）。

### 后端（`validateDataSourceConfig`）

- `http`：`field_mapping` 必须是对象，值为非空字符串；错误文案 `field_mapping 必须是变量编码到响应点路径的对象` / `field_mapping 条目非法：<key>`；
- `workflow`：同一形状校验；错误文案 `field_mapping 必须是变量编码到节点上下文路径的对象` / `field_mapping 条目非法：<key>`；
- `manual`：完全忽略该字段，不产生错误。

> 保存失败不会落库：前端校验失败时对话框不关闭；绕过前端直接调 API 时由后端返回 400。

---

## 四、实测（真实点击）

### 1. 界面新建 workflow 数据源并配置映射

- 数据源管理 → 「登记数据源」→ 名称 `WALK-WF-UI-620451`，provider 切到 `workflow`；
- 对话框出现 **「字段映射（JSON：变量编码 → 节点上下文路径）」** 与说明文案；
- 填 `{"temperature":"start_1.temperature","heat_loss_coef":"start_1.ratio"}` → 「保存」→ toast **「已登记」**；
- 列表行显示 **`映射 2 项`**；再次点「编辑」，字段映射原样回显；
- API 复查落库值：`{"temperature":"start_1.temperature","heat_loss_coef":"start_1.ratio"}`。

### 2. 非法输入

- 同对话框填 `{bad` → 「保存」→ toast **「字段映射必须是合法 JSON」**，对话框仍打开；
- 列表中没有 `WALK-WF-BAD-620451` 行，确认未落库。

### 3. 功能回归（界面配置的数据源跑工作流）

- 工作流 `走查工作流-620451`（`start_1 → m1(机理模型) → end_1`），节点上选择刚登记的 `WALK-WF-UI-620451` 并保存；
- 运行输入 `temperature=1600`、`ratio=0.05`；
- 结果：**执行成功**，节点 `m1` 输出 `endpoint_temp` = **1520**；
- `__mechanism` 含 `data_source_id=mmds_mw4mow6d56830a`、`data_source_name=WALK-WF-UI-620451`，以及 `version/model_id/invocation_id`。

### 4. manual 行为

- 打开登记对话框（默认 manual）：**没有字段映射输入框**，只显示 `manual 不使用字段映射…` 说明；
- 未创建任何 manual 测试数据。

---

## 五、截图

- 新建对话框：workflow 类型显示字段映射并已填写：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-workflow-mapping-dialog.png`
  ![new-dialog](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-mapping-dialog.png)
- 保存成功 + 编辑回显：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-workflow-mapping-saved.png`
  ![saved-echo](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-mapping-saved.png)
- 坏 JSON 提示且不落库（附加）：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-workflow-mapping-badjson.png`
  ![bad-json](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-mapping-badjson.png)
- 工作流运行 1520 与 `__mechanism`（附加）：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-workflow-mapping-run.png`
  ![run-1520](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-mapping-run.png)

---

## 六、构建、测试与重启

| 项 | 结果 |
|---|---|
| `pnpm ts-check` | 通过（tsc 无输出） |
| `pnpm test` | **215 passed / 0 failed**，含新增的 workflow 映射形状单测 |
| `pnpm build:standalone` | 成功 |
| 3000 服务 | 单实例：`7876`（`.next/standalone/server.js`）← `12556`（`scripts/start-standalone.mjs`）← `21396`（`logs/start-standalone.ps1`） |
| `app/logs/standalone.err.log` | **0 字节** |

> 构建前清理了旧构建在 `app/.next/standalone` 下遗留的无用 junction（仅删除链接，不触达目标），随后重新构建成功。

---

## 七、清理情况

| 对象 | 复查 |
|---|---|
| 数据源 `WALK-*` | 0 |
| 临时模型 `MM-WALK-*` / 走查模型 | 0 |
| 走查工作流 | 0 |
| 调用记录 / 工作流运行记录 | 按临时 model_id / data_source_id / workflow_id 删除 |
| 临时 Playwright 配置与 spec | 已删除 |
| Playwright 临时产物目录 | 已删除 |

截图保留在 `app/test-results/`。

---

## 八、剩余风险与未覆盖

- **仅校验形状，不校验路径是否存在**：`{"temperature":"start_1.nope"}` 可保存，运行期才报 `MISSING_FIELD` 并带缺失路径；这是与 http 一致的既有语义。
- **空映射允许**：`{}` 合法；workflow 运行时按变量编码同名取值，缺失再用 `source_values` 兜底。
- **manual 仍可经 API 携带 mapping 落库**（保持旧行为）；界面不展示、不校验。
- **【未覆盖】** http E2E 未重新点击；本次仅以单测覆盖 http 合法映射与既有错误路径（代码路径未改动，仅复用校验函数）。
- **【未覆盖】** workflow 数据源「测试」仍为空值校验（返回成功，不代表映射或上下文可用）。
