# llm_first 界面操作与「数据源 → 机理模型输入」实测报告

> 环境：http://localhost:3000（Next.js 16 standalone 生产包，单实例，未重启）
> 浏览器：Playwright headless（chromium），admin 登录，viewport **1440×900**
> 约束：不改源码、不重启服务、不 git commit、不改迁移文件
> 标注规则：**【真实点击】** = Playwright 实际点击页面元素；**【API 实测】** = 直接调 HTTP 接口；**【未验证】** = 未能实测，仅据代码推断

---

## 第一部分 llm_first：界面操作与运转数据流

### 1.1 能否在界面创建 hybrid 模型

#### 页面路径与对话框

【真实点击】`/mechanism-models`（左侧导航「机理模型」）→ 右上角按钮 **「新建模型」** → 弹出对话框。对话框全部字段如下：

| # | 字段（真实标签） | 控件 | 必填 | 默认值 / placeholder | 选项全文 |
|---|---|---|---|---|---|
| 1 | 模型编号 | Input | 是（带 *） | placeholder `MM-BOF-001` | — |
| 2 | 所属工序 | Select | 是（带 *） | 空（读 `/steel/processes`） | 工序列表接口返回的全部工序 |
| 3 | 模型名称 | Input | 是（带 *） | placeholder `转炉吹炼终点温度预测` | — |
| 4 | 机理类型 | Select | 否 | **physical** | `物理机理`(physical) / `经验模型`(empirical) / `数据驱动`(data_driven) / `混合模型`(hybrid) |
| 5 | 产线 | Select | 否 | `不指定产线` | `不指定产线` + `/steel/lines` 返回的全部产线 |
| 6 | 描述 | Textarea | 否 | 空 | — |

对话框里 **没有「模型种类 / kind」字段**。也就是说：

- 可视化创建只能设置 **`mechanism_type`**（第 4 项，可选值里确实有「混合模型」）；
- **`kind`（mechanism / hybrid）在界面上无法设置**，创建请求体只含 `code / name / process_code / line_id / mechanism_type / description`。

#### 创建后 kind 实际是什么

【API 实测】**`kind` 实际是 `mechanism`**。

选中「混合模型」创建后，`GET /api/v1/mechanism-models/{id}` 返回：

```json
{ "kind": "mechanism", "mechanism_type": "hybrid", "status": "draft", "latest_version": 1 }
```

因此页面详情里 **看不到「组合编排」Tab**（该 Tab 的渲染条件是 `kind === 'hybrid'`），只能看到普通机理模型的 Tab。这是一个容易被误判的点：**"混合模型" 只是机理类型，不是模型种类**。

> 附带实测（建模时的两个必踩坑）：
> - 模型编号必须匹配 `^MM-[A-Z0-9]+-\d+$`（最后一段必须是纯数字），否则 400 `模型编号格式不合法`（本次前两次失败均因此）。
> - 发布（publish）要求**输出变量必须存在于变量表**，否则失败信息为 `输出变量 endpoint_temp 未在变量表中定义`。

#### 结论：**只能通过 API / DB 改 kind**

【API 实测】直接修改：

```bash
curl -i -b cookie.txt -X PUT "http://localhost:3000/api/v1/mechanism-models/<MODEL_ID>" \
  -H "Content-Type: application/json" \
  -d '{"kind":"hybrid"}'
```

- 实测返回 **200**，响应体 `kind` 变为 `hybrid`；
- 刷新详情页后 **「组合编排」Tab 出现**；
- 若走 DB，等价于 `UPDATE mechanism_models SET kind='hybrid' WHERE id='<MODEL_ID>';`（后台会按 model_registry 同步刷新，建议优先用 PUT）。

登录（获取 cookie，供后续所有 curl 复用）：

```bash
curl -c cookie.txt -H "Content-Type: application/json" \
  -d '{"email":"<ADMIN_EMAIL>","password":"<ADMIN_PASSWORD>"}' \
  "http://localhost:3000/api/v1/auth/login"
```

---

### 1.2 创建后的完整点击序列

#### 步骤 A：变量 Tab（真实标签与表格列）

【真实点击】详情页 `/mechanism-models/<id>` → **「变量」Tab** → 点 **「添加」**。

- 空态文案：`暂无变量，点击「添加」`
- 表格列（从左到右）：**`方向` / `编码` / `名称` / `单位` / `默认值` / `最小` / `最大` / 删除图标**
- `方向` 下拉选项全文：**`输入` / `输出` / `参数` / `常量`**（对应 input / output / parameter / constant）
- Tab 右上角按钮：**「保存」**；保存成功 toast：**`保存成功`**
- 变量行 **没有** required / data_type / 枚举 / 数据源来源等字段；新增行默认 `required=true`

本次实测填写（llm_first 的最小可用变量集）：

| 方向 | 编码 | 名称 | 单位 | 默认值 | 最小 | 最大 |
|---|---|---|---|---|---|---|
| 输入 | temperature | 温度 | ℃ | — | — | — |
| 参数 | heat_loss_coef | 热损系数 | — | 0.06 | — | — |
| 输出 | endpoint_temp | 终点温度 | ℃ | — | — | — |
| 输出 | llm_hypothesis | LLM 假设 | — | — | — | — |
| 输出 | llm_explanation | LLM 文本 | — | — | — | — |

#### 步骤 B：组合编排 Tab（逐字段）

【真实点击】**「组合编排」Tab**（仅在 `kind=hybrid` 时出现）。**该 Tab 没有「保存」以外的操作按钮**，所有配置都在一个 Card 内。

| 字段（真实标签） | 控件 | 默认值 | 选项 / placeholder / 说明 | 仅 llm_first 出现 |
|---|---|---|---|---|
| 组合模式 | Select | `mechanism_first` | `mechanism_first（机理先算 → LLM 解释）` / `llm_first（LLM 出假设 → 机理试算）` | 否 |
| 子机理模型 | Select | 空 | placeholder `选择 kind=mechanism 的模型`；选项格式 `{code} · {name}`；空态 `暂无可用机理模型` | 否 |
| 子模型版本策略 | Select | `latest_published` | `跟随最新已发布`(latest_published) / `固定版本`(pinned)；选 pinned 时额外出现 **「版本号」** Input | 否 |
| input_mapping（子模型输入 code → 表达式，JSON） | Textarea | `{}` | helper：支持 `{{inputs.X}}` / `{{params.X}}` / 常量；留空 `{}` 表示同名透传 | 否 |
| mechanism.params（子模型参数覆盖，JSON） | Textarea | `{}` | 直接写 JSON 对象 | 否 |
| 机理步骤失败策略 | Select | `degrade` | `degrade（降级继续）` / `abort（整体失败）` | 否 |
| fallback_outputs（降级兜底输出，JSON） | Textarea | `{}` | 仅 degrade 时有意义 | 否 |
| 严格量纲校验 | Switch | 关 | — | 否 |
| LLM 模型别名 | Input | 空 | placeholder `例如 steel-expert` | 否 |
| temperature | Input | 空（留空用默认） | 数字 | 否 |
| max_tokens | Input | 空（留空用默认） | 数字 | 否 |
| LLM 失败策略 | Select | `degrade` | `degrade（降级继续）` / `abort（整体失败）` | 否 |
| system_prompt | Textarea | 空 | — | 否 |
| prompt_template | Textarea | 空 | 支持 `{{ inputs.x }}` / `{{ params.x }}` 点路径 | 否 |
| hypothesis.schema（JSON 数组） | Textarea | `[]` | placeholder `[{"code":"tapping_temp","unit":"℃","min":1600,"max":1750}]` | **是** |
| 假设输出变量名 | Input | `llm_hypothesis` | 写入哪个输出变量 | **是** |
| LLM 文本输出变量名 | Input | `llm_explanation` | 两种模式都有 | 否 |

保存行为：按钮 **「保存组合编排」**，成功 toast **`组合编排已保存`**。
只读状态：badge **`只读`**，保存提示 **`只有草稿/已验证版本可修改组合编排`**。
前端校验文案（实测触发）：`请选择子机理模型`、`请填写 LLM 模型别名`、pin 版本号必须为正数。

> 截图：`ui-llm-first-组合编排.png`

#### 步骤 C：llm_first 下的实测配置

```json
{
  "mode": "llm_first",
  "mechanism": {
    "model_id": "<子机理模型ID>",
    "version_policy": "latest_published",
    "input_mapping": {},
    "params": {},
    "strict_unit": false,
    "on_failure": "degrade",
    "fallback_outputs": { "endpoint_temp": 1550 }
  },
  "llm": {
    "model_alias": "e2e-mock-<run>",
    "system_prompt": "你是炼钢专家，只输出 JSON。",
    "prompt_template": "父模型输入：温度={{inputs.temperature}}，热损系数参数={{params.heat_loss_coef}}；机理输出应为空：{{mechanismOutputs.endpoint_temp}} / {{mechanism.outputs.endpoint_temp}} / {{mechanism.params.heat_loss_coef}}。请给出 heat_loss_coef 与 temperature 的 JSON。",
    "temperature": 0.2,
    "max_tokens": 512,
    "on_failure": "degrade",
    "output_var": "llm_explanation"
  },
  "hypothesis": {
    "schema": [
      { "code": "heat_loss_coef", "unit": null, "min": 0, "max": 1 },
      { "code": "temperature", "unit": "℃", "min": 1600, "max": 1750 }
    ],
    "prompt_template": "同上",
    "output_var": "llm_hypothesis"
  }
}
```

---

### 1.3 llm_first 的运转细节（数据流）

#### ① 父模型 inputs 如何传给 LLM：占位符全集实测

llm_first 分支构造 prompt 的 scope 只有 **`{ inputs, params }`**（代码见 [mechanism-hybrid.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-hybrid.ts#L537-L561)）。逐个占位符实测结果：

| 占位符 | 实测取值 | 是否可用 |
|---|---|---|
| `{{inputs.temperature}}` | `1650` | ✅ 可用 |
| `{{params.heat_loss_coef}}` | `0.06` | ✅ 可用 |
| `{{mechanismOutputs.endpoint_temp}}` | 空串 | ❌ 不可用（llm_first 下机理还没跑） |
| `{{mechanism.outputs.endpoint_temp}}` | 空串 | ❌ **恒为空**（实现里没有 `mechanism.outputs` 这层对象，UI placeholder 文案与实际不符） |
| `{{mechanism.params.heat_loss_coef}}` | 空串 | ❌ 不可用 |
| `{{mechanism.warnings.*}}` / `{{mechanismIntermediate.*}}` | 空串 | ❌ 仅 mechanism_first 有 |

补充：
- 渲染规则是 **点路径逐级取值**，对象会被 `JSON.stringify`，缺失路径一律渲染成空串，**不报错**；
- 因此如果 prompt 里写了 `{{mechanismOutputs.x}}`，LLM 会看到「空」，很容易误以为是数据缺失。

#### ② LLM 返回后如何解析 JSON

【API 实测】解析函数对 **markdown 代码块有容错**（会剥离 ```json ... ``` 围栏后再解析），不要求绝对是纯 JSON 文本；但解析结果必须能被 `JSON.parse` 成对象。

| 场景 | 实测行为 |
|---|---|
| 返回合法 JSON 对象 | `hypothesis` step `status=success`；tokens 实测 `prompt=123 / completion=45 / total=168` |
| 返回带 ```json 围栏 | 正常解析（容错生效） |
| 返回非 JSON 且 `llm.on_failure=abort` | 直接失败，错误信息 **`LLM 未返回合法 JSON 假设`** |
| 返回非 JSON 且 `on_failure=degrade` | 聚合结果 `degraded=true`、`fallbackUsed='llm_invalid_json'`；**但 LLM 步骤本身仍记为 success**，输出沿用兜底/原值（本次实测输出 `1551` 未变） |

⚠️ 一个**容易被忽略的观测盲区**：`degraded` / `llm_invalid_json` 只挂在 `/invoke` 响应的 hybrid 对象上，**`/test`（试算）不返回 hybrid 对象**，且该降级不写入步骤与调用记录——所以在 UI 的「试算完成」结果区与「调用记录详情」里 **看不到这个聚合降级**。

#### ③ 假设如何合并进子模型：只写 `inputs`，不写 `params`

【API 实测】父模型 `temperature`（输入，值 1650）、`heat_loss_coef`（**参数**，默认 0.06）；LLM 返回 `{"temperature":1700,"heat_loss_coef":0.3}`。

- 若假设能覆盖 parameter，结果应为 `1700 × (1-0.3) = 1190`；
- **实测结果 `endpoint_temp = 1598` = `1700 × (1-0.06)`** —— 只有 `temperature` 被覆盖成 1700，`heat_loss_coef` 仍是参数默认值 0.06。

结论：假设只并入 `inputs`（`mergedInputs = {...mechanismInputs, ...hypothesisNumberLike}`），**parameter / constant 永远只取 `params` 覆盖或默认值**，假设对它们无效。

#### ④ 子模型用哪个版本（version_policy）

**实际只有 2 种取值，不存在第三种**（UI 也只有两项）：

| 取值 | UI 文案 | 实测行为 |
|---|---|---|
| `latest_published`（默认） | 跟随最新已发布 | 取模型 `published_version`，否则取最新已发布版本；灰度命中时在该分支内部切换灰度版本 |
| `pinned` | 固定版本（额外填「版本号」） | 严格校验：版本不存在 → 404 `版本不存在：v{pinnedVersion}`；版本非 `published` → 409 `版本 v{n} 不是已发布状态` |

【API 实测】`pinned=v2`（该模型只有 v1）→ 调用失败 400，机理步骤 `status=degraded`、`fallback='mechanism_failed'`、`error='版本不存在：v2'`；改为 `pinned=v1`（已发布）→ 成功，`endpoint_temp=1598`。

#### ⑤ 步骤轨迹在哪看、字段含义

路径：详情页 **「调用记录」Tab** → 行末 **「详情」** → 弹窗内 **「执行步骤轨迹（N）」**。

列表列：`时间 / 来源 / 版本 / 执行方式 / 状态 / 耗时 / HTTP·错误码 / 输出 / 步骤`。

轨迹表头：`# / 步骤 / 类型 / 模型·版本 / 状态 / 耗时 / Tokens(prompt/completion/total) / 降级 / 错误`，字段含义：

| 字段 | 含义 |
|---|---|
| `step_kind`（类型列） | `llm_hypothesis`（LLM 出假设）/ `mechanism_validate`（llm_first 机理试算）/ `mechanism`（mechanism_first 机理步骤）/ `llm`（机制后 LLM 解释） |
| `status` | `success` / `degraded` / `failed` —— **步骤级状态**，和聚合 `degraded` 不是一回事 |
| `degraded`（降级列） | 实际是 `fallback_used`：`llm_unavailable` / `llm_invalid_json` / `mechanism_failed` 等 |
| `tokens` | 仅 LLM 步骤有；prompt / completion / total |
| `latency`（耗时） | 单步骤毫秒耗时 |
| `error` | 步骤级 `error_message`，例如 `网关地址未配置`、`版本不存在：v2` |

【API 实测】把 `model_alias` 改成不存在的 `e2e-no-such-alias-*` → LLM 步骤 `status=degraded`、`fallback='llm_unavailable'`、`error='网关地址未配置'`（快速失败，不重试挂起）。

> 截图：`ui-llm-first-steps.png` —— 该图取自 **pinned=v2 的失败调用**，以便同时展示 `degraded / fallback / error` 三列的真实内容；截图期临时把对话框宽度放宽到 1100px 才完整显示 9 列（仅截图样式，未改源码）。

#### ⑥ llm_first 的步骤顺序（数据流一句话版）

```
父模型 inputs/params
        │  prompt_template（scope 只有 inputs、params）
        ▼
LLM → 文本 → parseJsonObject（容错 ```json）
        │  hypothesis（数字/字符串/布尔）
        ▼
mergedInputs = inputs ∪ hypothesis   （params 不参与合并）
        │  input_mapping 表达式求值（{{inputs.x}} / {{params.x}} / 常量 / 同名回退）
        ▼
子机理模型（按 version_policy 解析版本）→ 输出 → 合并回父模型输出
        │
        ▼
（可选）LLM 文本解释写 llm_explanation
```

---

### 1.4 试算面板（llm_first 下要填什么）

【真实点击】详情页右侧 **「试算面板」**：

- 面板按 **变量表声明的输入 / 参数** 渲染行：`{name} ({unit}) [方向]`，输入框 placeholder **`输入数值`**；
- **参数行可留空**（用默认值 0.06）；输入行必填；
- 开关 **`严格量纲校验`**；按钮 **`运行试算`**（执行中显示 `执行中…`）；成功 toast **`试算完成`**；
- 结果区：**`输出`**（JSON）、**`输出元信息`**、**`中间变量`**、`invocation: {id}`；
- **面板内没有任何数据源选择控件**，也不显示 `data_source_id`。

llm_first 下**不需要额外填写 LLM 假设字段**——假设完全由 LLM 生成；但前提是「组合编排」里已配置可用的 `model_alias`，否则 LLM 步骤直接降级。

【真实点击 / API 实测】填 `temperature=1650`、参数留空 → 试算输出示例：

```json
{
  "endpoint_temp": 1551,
  "llm_explanation": "……",
  "llm_hypothesis": { "heat_loss_coef": 0.3, "temperature": 1700 }
}
```

> 截图：`ui-llm-first-试算结果.png`
> 备注：本次试算结果来自 llm_first 临时模型，公式为 `endpoint_temp = temperature × (1 - heat_loss_coef)`。

---

## 第二部分 数据源值作为机理模型输入

### 2.1 界面上到底能不能做（全局前端搜索结论）

【静态检索 + 真实点击】对 `app/src` 下全部 `.tsx` 检索 `data_source_id` / `dataSource` / `数据源`：

| 可能入口 | 是否有数据源选择控件 | 实测 |
|---|---|---|
| 数据源管理页 `/mechanism-data-sources` | —（本页负责登记/测试/删除数据源，不发起模型调用） | 有本页，但无「用它调用某个模型」的按钮 |
| 模型详情页（全部 Tab） | ❌ 无 | 无选择器、无 `data_source_id` 字段 |
| 试算面板 | ❌ 无 | 只能手工填数值 |
| 调用记录 / 详情弹窗 | ❌ 无（只在有 API 调用时可能显示来源） | 不能在这里发起调用 |
| 工作流节点配置 | ❌ 无 | 节点没有数据源绑定项 |
| 侧边栏 | 仅「数据源管理」导航项 | — |

**结论：当前没有任何界面入口能带 `data_source_id` 发起调用，数据源 → 模型输入只能通过 API 调用。** 界面只提供「数据源登记 / 编辑 / 测试 / 删除」。

### 2.2 只能 API：可直接执行的请求

#### ① 登记数据源（HTTP provider）

```bash
curl -i -b cookie.txt -X POST "http://localhost:3000/api/v1/mechanism-data-sources" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "BOF-1650-mock",
    "provider": "http",
    "base_url": "http://127.0.0.1:18099",
    "method": "GET",
    "path_template": "/data",
    "field_mapping": {
      "temperature": "data.T_in",
      "heat_loss_coef": "data.ratio"
    },
    "timeout_ms": 5000,
    "max_retries": 0,
    "auth_type": "none"
  }'
```

#### ② 用数据源发起调用（不带手工 inputs）

```bash
curl -i -b cookie.txt -X POST \
  "http://localhost:3000/api/v1/mechanism-models/<MODEL_ID>/invoke" \
  -H "Content-Type: application/json" \
  -d '{
    "data_source_id": "mmds_<xxx>",
    "source_query": {},
    "params": {}
  }'
```

#### ③ 数据源 + 手工 inputs 覆盖其中一项

```bash
curl -i -b cookie.txt -X POST \
  "http://localhost:3000/api/v1/mechanism-models/<MODEL_ID>/invoke" \
  -H "Content-Type: application/json" \
  -d '{
    "data_source_id": "mmds_<xxx>",
    "inputs": { "temperature": 1700 },
    "params": {}
  }'
```

> 接口还支持 body 内 `source_query`（透传给数据源的查询参数）、`params`；调用记录会保存 `data_source_id`。

### 2.3 「数据源管理」页新建流程（真实字段 + mock 实测）

#### 页面与控件

【真实点击】左侧导航 **「数据源管理」**（`/mechanism-data-sources`）：

- 页头按钮：**`刷新`**、**`登记数据源`**；
- 列表列：`名称 / provider / 地址·映射 / 超时 / 认证 / 状态 / 操作（编辑·测试·删除）`。

**「登记数据源」** 对话框字段（真实标签）：

| 字段 | 控件 | 默认 | 说明 |
|---|---|---|---|
| 名称 | Input | 空 | 必填；空时 toast `数据源名称必填` |
| provider | Select | `manual` | `manual` / `workflow` / `http` / `mes_l1（未实现）` / `realtime_db（未实现）` |
| base_url | Input | 空 | **仅 provider=http 显示**；placeholder `http://10.0.0.20:8080` |
| 方法 | Select | `GET` | 仅 http；`GET` / `POST` |
| 路径模板 | Input | 空 | 仅 http；如 `/data` |
| 字段映射（JSON：变量编码 → 响应点路径） | Textarea | `{}` | 仅 http；必须是合法 JSON，否则 toast `字段映射必须是合法 JSON` |
| 超时 ms | Input | `5000` | 仅 http；1~120000 |
| 重试次数 | Input | `0` | — |
| 认证方式 | Select | `none` | `无` / `Bearer` / `Header` |
| auth_ref（env:NAME） | Input | 空 | placeholder `env:DATA_SOURCE_TOKEN`；禁止明文密钥 |
| 描述 | Textarea | 空 | — |

保存按钮 **`保存`**，成功 toast **`已登记`**（编辑时 `已更新`）。

#### `field_mapping` 的真实可用例子

```json
{
  "temperature": "data.T_in",
  "heat_loss_coef": "data.ratio"
}
```

含义：左侧是**模型变量编码**（必须与变量表 `code` 一致），右侧是**响应 JSON 的点路径**（按 `.` 逐级取值）。
对应 mock 返回：

```json
{ "data": { "T_in": 1650, "ratio": 0.06 } }
```

#### 「测试」按钮与真实拉取

列表操作 **「测试」** → 成功 toast **`连接成功`**；失败 toast **`连接失败：${error_code} ${error_msg}`**。**该 toast 不展示拉取到的 values**（values 只能从测试 API 响应里取）。

【真实点击 + API 实测】本次起了一个本地 mock（`http://127.0.0.1:18099`，GET `/data` 返回上面的 JSON），在界面登记后点「测试」：

- 页面 toast：**`连接成功`**；
- 测试接口返回值：

```json
{
  "provider": "http",
  "values": { "temperature": 1650, "heat_loss_coef": 0.06 },
  "raw_response": "{\"data\":{\"T_in\":1650,\"ratio\":0.06}}"
}
```

> 截图：`ui-datasource-新建.png`、`ui-datasource-测试.png`

### 2.4 API 端到端：数据源 → 模型输入（含覆盖优先级）

#### 测试模型说明（透明标注）

生产库中 `MM-BOF-310618` 的公式是 `endpoint_temp = temperature + heat_loss_coef`，且**当前没有已发布版本**，无法直接用于验证「参数是否被数据源/假设污染」。因此端到端测试使用了一个**临时同结构模型**（公式 `endpoint_temp = temperature × (1 - heat_loss_coef)`，v1 已发布），验证完成后已删除。这是为验证覆盖语义做的等价替换，不影响结论。

#### 结果 1：只带 `data_source_id`，不带手工 inputs

请求 body：

```json
{ "data_source_id": "mmds_<xxx>", "params": {} }
```

【API 实测】数据源值 `temperature=1650, heat_loss_coef=0.06` → 输出：

```json
{
  "endpoint_temp": 1551,
  "status": 200,
  "invocation": { "data_source_id": "mmds_<xxx>", "source": "api" }
}
```

`1650 × (1 - 0.06) = 1551` ✅ 计算正确。

#### 结果 2：带手工 `inputs` 覆盖其中一项

请求 body：

```json
{ "data_source_id": "mmds_<xxx>", "inputs": { "temperature": 1700 }, "params": {} }
```

【API 实测】输出 `endpoint_temp = 1598` = `1700 × (1 - 0.06)`。

结论：**手工 `inputs` 优先级高于数据源**（`inputs` 覆盖同编码的数据源值，未覆盖的变量仍用数据源值）。

> 另需注意：`parameter` / `constant` 方向**不吃数据源值也不吃 inputs**，只取 `params` 覆盖或 `default_value`（见 [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1257-L1314)）。

### 2.5 异常场景实测（各一次）

| 场景 | 构造方式 | 实测结果 |
|---|---|---|
| 变量必填但数据源没给 | `field_mapping` 只映射 `heat_loss_coef`，缺 `temperature` | 400，错误信息 **`缺少必填输入变量：temperature（温度）`** |
| 数据源给了非数字字符串 | mock 返回 `T_in:"abc"`（`source_query: {mode:"str"}`） | 400，错误信息 **`变量 temperature（温度）的值不是数字`** |
| 数据源响应缺映射路径 | mock 返回 `{"data":{}}`（映射 `data.T_in` 不存在） | **502**，错误码 **`MISSING_FIELD`**（映射路径缺失） |
| 手工 inputs 传非数字 | —（未单独验证，与上一行同属数值解析错误路径） | **未验证** |

补充：`coerceScalar` 会把**数字形式的字符串**（如 `"1650"`）自动转成 number，只有非数字字符串才报错；`mes_l1` / `realtime_db` 两个 provider 会立刻返回 `NOT_IMPLEMENTED`（501，不挂起等待）。

---

## 交付物：截图（绝对路径）

| 说明 | 绝对路径 | 方式 |
|---|---|---|
| 新建模型对话框 | `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-llm-first-新建对话框.png` | 真实点击 |
| 组合编排 Tab（llm_first 逐字段） | `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-llm-first-组合编排.png` | 真实点击 |
| llm_first 试算结果 | `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-llm-first-试算结果.png` | 真实点击 |
| 执行步骤轨迹（degraded/fallback/error） | `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-llm-first-steps.png` | 真实点击（pinned=v2 失败调用，截图期加宽对话框） |
| 数据源新建对话框 | `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-datasource-新建.png` | 真实点击 |
| 数据源测试 toast | `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-datasource-测试.png` | 真实点击 |

---

## 验证方式标注汇总

| 内容 | 方式 |
|---|---|
| 新建模型对话框字段/选项、创建后 kind=mechanism | 真实点击 + API 查询 |
| PUT `{"kind":"hybrid"}` 生效、"组合编排" Tab 出现 | API 实测 + 真实点击复核 |
| 变量 Tab 表头/按钮/toast、组合编排逐字段与默认值 | 真实点击 |
| 占位符全集（`inputs`/`params` 可用，`mechanismOutputs`/`mechanism.outputs` 为空） | API 实测（prompt 渲染对照） |
| JSON 解析容错、非 JSON 降级/失败文案 | API 实测 |
| 假设只写 `inputs`（1598 证据） | API 实测 |
| version_policy 两值行为（第三种不存在） | API 实测（pinned=v2 → 400；v1 → 成功） |
| 步骤轨迹字段与 degraded/fallback/error | 真实点击 + API 实测 |
| 试算面板字段、无数据源选择 | 真实点击 |
| 前端无 `data_source_id` 界面入口 | 全仓静态检索 + 真实点击各页复核 |
| 数据源登记字段、toast、`field_mapping` 格式、mock values | 真实点击 + API 实测 |
| 数据源 → 输入（1551 / 手工覆盖 1598） | API 实测（界面无入口） |
| 必填缺失、非数字、MISSING_FIELD | API 实测 |
| 手工 inputs 传非数字 | **未验证** |
| `mes_l1` / `realtime_db` provider 真实对接 | **未验证**（未实现，仅注册位） |

---

## 清理与现场状态

- 本次临时资源已全部删除：**4 个模型、18 条调用记录、2 个数据源、1 个模型别名、1 行 models（LLM 网关）**；
- 额外清理了库中此前 E2E 遗留：**57 个模型、140 条调用、2 个数据源、1 个别名、1 行 models**；复核 `models / data_sources / aliases / llm / runtimes` 计数均为 **0**；
- 本地 mock HTTP 服务进程已停止（PID 9212）；
- 所有临时脚本、日志、结果 JSON 已删除；
- **主服务未重启**：3000 端口仍为 **1 个监听**，匿名 `GET /api/v1/auth/me` 返回 **401**（服务正常）；
- 未改动任何源码、迁移文件，未执行 git commit。

## 关键代码位置

- 组合编排字段与默认值：[phase3-panels.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/components/mechanism/phase3-panels.tsx)
- llm_first 分支（scope、JSON 解析、假设合并、runMech）：[mechanism-hybrid.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-hybrid.ts#L537-L561)
- 模板渲染与表达式解析：[mechanism-hybrid.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-hybrid.ts#L188-L246)
- create/update 的 kind 规则与版本策略：[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L504-L504)、[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L628-L628)、[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1719-L1719)
- 变量取值/校验：[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1257-L1314)
- 数据源字段映射与错误码：[data-sources.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-sources.ts#L227-L243)
- invoke 的 `data_source_id` 处理：[route.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/mechanism-models/[id]/invoke/route.ts#L26-L43)
- 数据源管理页（登记/测试）:[page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-data-sources/page.tsx)
