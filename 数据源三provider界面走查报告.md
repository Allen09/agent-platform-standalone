# 数据源三 provider 界面走查报告（manual / workflow / http）

> 环境：`http://127.0.0.1:3000`（Next.js standalone 生产包，单实例，**未重启**）
> 走查时间：2026-11-06 14:28（北京时间）
> 浏览器：Playwright headless Chromium，viewer/admin 登录态，viewport **1440×900**
> 载体模型：`MM-BOF-310618`（id `mm_mw03dfqs001ad3`，v1 · 已校验），公式
> `endpoint_temp = temperature * (1 - heat_loss_coef)`
> 约束：走查期间**未修改源码**、未 `git commit`、未新增 DDL；临时对象已清理。

**证据标注**

- **【真实点击】**：Playwright 实际点击/输入页面元素并观察到界面变化；
- **【仅代码确认】**：未在界面操作，依据源码或直接 HTTP/DB 操作确认；
- **【未验证】**：未覆盖，仅据代码推断。

---

## 一、三种 provider 对照

| 维度 | manual | workflow | http |
|---|---|---|---|
| 值来源 | 调用方传入的 `source_values`（界面「数据源自带值」） | 工作流节点执行上下文，按 `field_mapping` 的「变量编码 → 上下文路径」取值；无上下文时等同 manual | 远端 HTTP 接口响应，按 `field_mapping` 从响应点路径取值 |
| 是否发请求 | 否 | 否 | 是（GET 拼 URL query；POST 以 JSON body 发送 query） |
| 是否读节点上下文 | 否（所有场景只认 `values`） | 仅「工作流节点执行」读；试算/HTTP invoke 无上下文，退化为 manual | 否 |
| 界面可达性 | 登记、试算面板选择、填自带值：全部可达 | 登记可达，但**登记/编辑对话框不提供 `field_mapping` 输入**（仅 http 显示该字段）；节点选择可达 | 登记、`测试`、试算面板选择、查询参数：全部可达 |
| 典型用途 | 手工试算、临时覆盖、离线演练 | 上游节点输出直接作为机理模型输入 | 接入外部系统/L1 实时值，支持 GET/POST、超时、auth_ref |

---

## 二、manual provider

### 适用场景

需要人工给定变量值做试算，或临时覆盖数据源值；不访问任何外部系统。

### 界面操作步骤

1. **【真实点击】** 左侧导航「数据源管理」（`/mechanism-data-sources`）→ 右上角「登记数据源」→ 对话框第一行填名称 `WALK-手工-489808`，provider 保持默认 `manual` → 点「保存」。
   - 出现 toast：**「已登记」**；列表首行出现该数据源，provider 列 `manual`，地址/映射列为 `-`。
2. **【真实点击】** 进入机理模型详情 `/mechanism-models/mm_mw03dfqs001ad3` → 版本下拉选 **`v1 · 已校验`** → 右侧「试算面板」的「数据源」下拉选 `WALK-手工-489808`。
   - 选中后出现 **「数据源自带值（JSON，变量编码 → 值）」** 文本域，placeholder 为
     `{"temperature": 1600, "heat_loss_coef": 0.05}`。
3. **【真实点击】** 在自带值框填 `{"temperature":1600,"heat_loss_coef":0.05}` → 点「运行试算」。
   - 输出区 `endpoint_temp` = **1520**；toast：**「试算完成（数据源：WALK-手工-489808）」**。
4. **【真实点击】** 在变量区「钢水温度」输入框手工填 `1700`，再次「运行试算」→ 输出 **1615**，验证「手工值覆盖数据源值」。

### 实测数值

| 项 | 数值 / 说明 |
|---|---|
| 数据源返回（source_values） | `temperature=1600`，`heat_loss_coef=0.05` |
| 首次输出 | `1600 * (1 - 0.05)` = **1520** |
| 手工覆盖后 | `temperature=1700` 覆盖 1600，`1700 * (1 - 0.05)` = **1615** |
| 覆盖前后差异 | +95℃（1520 → 1615） |

### 截图

- 数据源列表 + 「已登记」toast：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-manual-ds.png`
  ![manual 登记](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-manual-ds.png)
- 试算面板：自带值 JSON、输出 1520、完成 toast：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-manual-1.png`
  ![manual 试算 1520](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-manual-1.png)
- 手工 1700 覆盖后输出 1615：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-manual-override.png`
  ![manual 覆盖 1615](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-manual-override.png)

### 注意点

- `manual` 在试算、`/invoke`、工作流节点三种场景都**只认 `source_values`**；不读上下文、不发请求。
- 试算面板选中 manual 后，「数据源查询参数」仍可见，但对 manual 不生效（不会拼 URL/body）。
- 数据源列表的「测试」按钮对 manual 也返回成功（`连接成功`）——**【仅代码确认】**，它只是空值校验，**不代表真的连通了某个系统**。

---

## 三、workflow provider

### 适用场景

把工作流上游节点的输出直接作为机理模型输入，例如 `start` 节点传入的 `temperature`、`ratio`。

### 界面操作步骤

1. **【仅代码确认】** 在「数据源管理」页登记 `WALK-流程-489808`（provider `workflow`），并配置
   ```json
   {"temperature":"start_1.temperature","heat_loss_coef":"start_1.ratio"}
   ```
   - **界面缺口**：登记/编辑对话框的 `field_mapping` 文本域只在 provider = `http` 时渲染（`{form.provider === 'http' && ...}`），workflow 类型无法在界面上填映射。因此该数据源通过 API 预置，界面只能登记名称与 provider。
2. **【仅代码确认】** 工作流图 `start_1 → m1(机理模型) → end_1` 通过 API 预置（节点结构、边、`start_1` 的 `input_vars` 为 `temperature`/`ratio`）；界面正常打开该工作流即可操作。临时模型 `MM-WALK-489808` 需先发布，供节点「跟随最新发布版」使用。
3. **【真实点击】** 进入 `/workflow` → 顶部下拉选「走查工作流-489808」→ 点击画布节点「走查机理节点」。
   - 右侧「节点配置」出现：`数据源（可选）`、`数据源查询参数（JSON，可选）`、`数据源自带值（JSON，可选）`。
4. **【真实点击】** 「数据源（可选）」下拉选 `WALK-流程-489808` → 出现自带值框（placeholder `{"temperature": 1600, "heat_loss_coef": 0.05}`，下方说明：workflow provider 按 `field_mapping` 从节点上下文取值）→ 点「保存」。
5. **【真实点击】** 点「执行」→ 弹窗「运行工作流」，`temperature` 填 `1600`，`ratio` 填 `0.05` → 点「开始运行」。
6. **【真实点击】** 运行完成后切「执行结果」Tab，点开节点 `m1` 展开输入/输出。

### 实测数值

| 项 | 数值 / 说明 |
|---|---|
| start 节点输入 | `temperature=1600`，`ratio=0.05` |
| 数据源映射取值 | `temperature ← start_1.temperature = 1600`；`heat_loss_coef ← start_1.ratio = 0.05` |
| 节点输出 | `endpoint_temp` = **1520** |
| `__mechanism` | `version=1`、`model_id=mm_mw41f6n46f3660`、`data_source_id=mmds_mw41f6kydf0842`、`data_source_name=WALK-流程-489808`、`invocation_id=miinv_mw41foyccb87b1` |

### 负例：mapping 路径写错

- **【真实点击】** 节点改用 `WALK-流程坏路径-489808`（映射 `heat_loss_coef → start_1.ratio_missing`）→ 保存 → 再次执行（输入仍 1600 / 0.05）。
- **【真实点击】** 「执行结果」显示：
  - 状态：**「执行失败」**；
  - 错误：**`节点「走查机理节点」执行失败：数据源上下文缺少映射字段：heat_loss_coef(start_1.ratio_missing)`**。
- **【仅代码确认】** 后端错误码为 `MISSING_FIELD`（HTTP 502 语义），UI 只展示 message，错误码需从接口/日志确认。

### 截图

- 节点配置：选中 workflow 数据源 + 自带值框：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-workflow-config.png`
  ![workflow 节点配置](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-config.png)
- 执行结果：`endpoint_temp=1520` 与 `__mechanism`（含 data_source_id / name）：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-workflow-node.png`
  ![workflow 节点输出](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-node.png)
- 负例报错：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-workflow-bad-mapping.png`
  ![workflow 坏 mapping](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-workflow-bad-mapping.png)

### 注意点

- **语义边界**：`field_mapping` 在节点执行场景表示「变量编码 → 节点上下文路径」，未配置时按变量编码从上下文同名取值；在试算/HTTP invoke 场景没有节点上下文，workflow 退化为 manual（只认 `source_values`），不报错。
- **界面缺口（未修复）**：workflow 数据源的 `field_mapping` 无法在界面登记/编辑，必须走 API；否则只能靠「同名取值」使用。这是本次走查发现的真实可用性缺口，按“只验证取证”的约定未改代码。
- 节点上没有配置 `mechanism_source_values` 时，合并优先级仍是「数据源铺底、手工 inputs/params 覆盖」。

---

## 四、http provider

### 适用场景

接入远端 REST 服务（MES/L1/实时库网关等）。支持 GET/POST、路径模板、超时、字段映射与 `auth_ref`。

### 界面操作步骤

1. **【真实点击】** 「数据源管理」→「登记数据源」→ 名称 `WALK-HTTP-GET-489808`，provider 选 `http` → 依次填
   - `base_url = http://127.0.0.1:18090`
   - 方法 `GET`（默认）
   - 路径 `path_template = /ds/get`
   - 字段映射：
     ```json
     {"temperature":"data.T_in","heat_loss_coef":"data.ratio"}
     ```
   - 点「保存」→ toast **「已登记」**。
2. **【真实点击】** 同样方式登记 `WALK-HTTP-POST-489808`，方法选 `POST`，路径 `/ds/post`。
3. **【真实点击】** 在 GET 行点「测试」→ toast **「连接成功」**。
4. **【真实点击】** 进入模型详情 → 选 `v1 · 已校验` → 试算面板数据源选 `WALK-HTTP-GET-489808`。
   - **「数据源自带值」输入框消失**，原位出现灰色说明：**「该数据源由远端拉取，此处不生效」**；「数据源查询参数」仍可用。
5. **【真实点击】** 查询参数填 `{"batch":"B2026-1106"}` → 「运行试算」→ 输出 **1551**，toast「试算完成（数据源：WALK-HTTP-GET-489808）」。
6. **【真实点击】** 切换数据源为 `WALK-HTTP-POST-489808`（自带值框仍隐藏）→ 查询参数填 `{"batch":"B2026-1106","mode":"post"}` → 「运行试算」→ 输出 **1551**。

### 实测数值与请求形状

本地 mock 服务（`127.0.0.1:18090`）返回固定响应：

```json
{"data":{"T_in":1650,"ratio":0.06}}
```

实测请求记录（mock 侧落盘）：

| 时点 | 触发动作 | 方法 | 实际到达形状 | 数据源解析结果 |
|---|---|---|---|---|
| 14:28:24 | 数据源行「测试」 | GET | `GET /ds/get`，query 为空 `{}` | 未取值（测试仅验证连通） |
| 14:28:27 | 试算（GET 数据源） | GET | `GET /ds/get?batch=B2026-1106` | `temperature=1650`、`heat_loss_coef=0.06` |
| 14:28:29 | 试算（POST 数据源） | POST | `POST /ds/post`，body `{"batch":"B2026-1106","mode":"post"}`，URL 无 query | 同上 |

最终输出：

- `1650 * (1 - 0.06)` = **1551**（GET 与 POST 相同）。

### 截图

- 「测试」成功 toast：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-http-ds-test.png`
  ![http 测试](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-http-ds-test.png)
- GET 数据源试算 + 自带值隐藏提示 + 输出 1551：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-http-test.png`
  ![http GET 试算](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-http-test.png)
- POST 数据源试算：`D:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-ds-http-post-test.png`
  ![http POST 试算](file:///D:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/test-results/ui-ds-http-post-test.png)

（`ui-ds-http-test.png` 的灰色提示文案在 1440×900 截图中字号较小，放大后可见原文「该数据源由远端拉取，此处不生效」。）

### 注意点

- **GET vs POST 的 query 去向**：GET 把「数据源查询参数」拼到 URL query；POST 把它整体作为 JSON body，URL 不带 query。
- 选 http 时自带值输入框不渲染（`data-testid="test-source-values"` 数量为 0），只显示提示；手工变量值仍可覆盖数据源值。
- 数据源「测试」不传查询参数、也不展示响应原文，只能证明地址和方法可达；字段映射是否正确要靠试算验证。

---

## 五、清理与服务状态

### 临时对象清理

结束后按名称/ID 删除并复查：

| 对象 | 处理 | 复查结果 |
|---|---|---|
| 数据源 `WALK-*`（manual / workflow / workflow 坏路径 / http GET / http POST） | API + SQL 删除 | `mechanism_data_sources` 匹配 `WALK-%` = **0** |
| 临时机理模型 `MM-WALK-*` / 走查模型 | SQL 删除（级联版本、变量、公式） | `mechanism_models` 匹配 = **0** |
| 走查工作流 `走查工作流-*` | SQL 删除（级联 runs/node_runs） | `workflows` 匹配 = **0** |
| 调用记录 / 工作流运行记录 | 按 model_id / data_source_id / workflow_id 删除 | 随临时对象一并清理 |
| 本地 mock 服务（18090） | `Stop-Process` | 端口已无监听 |
| 走查临时 Playwright 配置与 spec | 文件删除 | `e2e/__walkthrough-ds.spec.ts`、`playwright.walkthrough.config.ts` 已不存在 |

> 数据对象复查输出：`ds {n:0} models {n:0} workflows {n:0}`（另 `mechanism_model_invocations` 按临时 ID 删除）。
> 本报告使用的截图保留在 `app/test-results/`；Playwright 临时产物目录已删除。

### 服务状态

- `3000` 端口 **单实例**监听：
  - `3792`（`.next/standalone/server.js`，监听进程）
  - ← `8200`（`scripts/start-standalone.mjs`）
  - ← `1952`（`powershell -File ...` 启动壳）
- `app/logs/standalone.err.log`：**0 字节**（无错误输出）。
- 本次走查**未重启** 3000、未重新构建（无源码改动）。

---

## 六、走查发现与剩余风险

### 发现 1：workflow 数据源无法在界面配置 `field_mapping`（未修复）

- 登记/编辑对话框只在 `provider === 'http'` 时渲染「字段映射」文本域；
- 选择 `workflow` 时无法填写「变量编码 → 上下文路径」，而这是 workflow provider 在节点执行时正确取值的关键；
- 本次因此改为 **API 预置** `field_mapping`。若后续要支持纯界面配置，需要在对话框中为 workflow provider 增加映射输入与字段说明。
- 按“走查期间不改代码”的约定，本次**仅记录，不修复**。

### 发现 2：manual/workflow 的「测试」语义偏弱

- 「测试」对 manual/workflow 也返回「连接成功」，实际只是空值通过，不验证任何外部连通性；
- 对 http 才真正发请求（本次 GET `/ds/get` 已落盘记录）。

### 剩余风险 / 未覆盖

- **【未验证】** `mes_l1` / `realtime_db`：仅注册位，调用返回 `NOT_IMPLEMENTED`，本次未走界面。
- **【未验证】** http 的 `auth_ref`（env/secret 引用）、超时重试、非 2xx/超时错误提示。
- **【未验证】** 试算面板中 workflow provider 的「无上下文退化」路径（本次只在节点执行场景验证 workflow）。
- **【仅代码确认】** 合并优先级「数据源铺底、手工覆盖」：manual 路径用 1700 覆盖已验证；workflow/http 节点场景未单独做覆盖实验。

---

## 附：本次使用的关键页面与接口

| 用途 | 路径 / 接口 |
|---|---|
| 数据源管理 | `/mechanism-data-sources`；`POST/PUT/GET/DELETE /api/v1/mechanism-data-sources` |
| 模型详情与试算 | `/mechanism-models/mm_mw03dfqs001ad3`；`POST /api/v1/mechanism-models/:id/versions/:vid/test` |
| 工作流编排与运行 | `/workflow`；`PUT /api/v1/workflows/:id`、`POST /api/v1/workflows/:id/runs`、`GET /api/v1/workflows/runs/:runId` |
| 本地 mock 数据源 | `GET http://127.0.0.1:18090/ds/get`、`POST http://127.0.0.1:18090/ds/post` |
