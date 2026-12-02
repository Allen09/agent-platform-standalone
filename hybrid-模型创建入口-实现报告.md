# hybrid 模型创建入口：实现与验证报告

> 服务地址：http://localhost:3000（单实例，未改端口）
> 验证方式：Playwright headless（chromium，admin 登录，1440×900）+ API + DB 复核
> 约束遵守：未 git commit；未改动 `001~012` 迁移（`kind` 列在 `006_mechanism_models.sql` 已存在，无需 DDL）

---

## 一、改动文件

| 文件 | 改动 |
|---|---|
| `app/src/app/mechanism-models/page.tsx` | 「新建模型」对话框新增「模型种类」Select，`form` 增加 `kind`（默认 `mechanism`），创建请求体提交 `kind`；选择混合模型时自动把「机理类型」切到 `hybrid`（切回普通模型时若机理类型仍是 hybrid 则回到 physical）；列表页模型名称后新增 `hybrid 组合` 徽标 |
| `app/src/lib/mechanism.ts` | 新增导出函数 `normalizeModelKind`（白名单 + 默认值 + 400 校验）；`createModel` 改用该函数。原有 registry / 版本插入逻辑复用同一个 `kind` 变量，未改 SQL |
| `app/src/lib/mechanism-kind.test.ts` | 新增单测：白名单、缺省默认值、非法值 400 |
| `app/package.json` | `test` 脚本加入 `src/lib/mechanism-kind.test.ts` |

未新增 DDL、未改迁移。

---

## 二、对话框字段与默认值

「新建模型」对话框（`/mechanism-models` → 右上「新建模型」）现在的字段顺序：

1. 模型编号 *（placeholder `MM-BOF-001`）
2. 模型名称 *（placeholder `转炉吹炼终点温度预测`）
3. **模型种类（新增）** — Select，默认 **`普通机理模型`**
   - 选项：`普通机理模型`(mechanism) / `混合模型（机理 + LLM）`(hybrid)
   - 说明文案：`混合模型创建后会出现「组合编排」Tab，可让 LLM 产出假设或解释；普通机理模型仅按公式计算。`
4. 所属工序 *、机理类型（默认 `物理机理`）、产线（默认 `不指定产线`）、描述

行为细节：
- 选「混合模型（机理 + LLM）」时，机理类型自动设为 `混合模型`(hybrid)；切回「普通机理模型」时，若机理类型仍是 hybrid 则自动回到 `物理机理`，避免出现「kind=mechanism 但 mechanism_type=hybrid」的歧义组合。
- 创建请求体新增 `kind` 字段；创建成功后详情页直接出现「组合编排」Tab（无需再 PUT）。
- 编辑：现有页面 **没有模型元数据编辑入口**，因此不存在可改 kind 的界面字段（需求 4 已满足）。API `PATCH/PUT` 仍保留原有的 `kind` 可更新能力，未在本次收窄。

---

## 三、后端校验

```ts
/** 模型种类白名单；缺省为 mechanism，非法值返回 400 */
export function normalizeModelKind(value: unknown): ModelKind {
  if (value === undefined || value === null || value === '') return 'mechanism';
  if (value === 'mechanism' || value === 'hybrid') return value;
  throw new MechanismError(`模型种类非法：${String(value)}，仅支持 mechanism / hybrid`, 400);
}
```

- `createModel` 在写库前调用 `normalizeModelKind(input.kind)`；
- registry 插入（`model_registry.kind`）与 `mechanism_models.kind` 使用同一个 `kind` 变量；
- hybrid 模型的 v1 版本：`execution_mode='hybrid'`、`hybrid_plan='{}'`，创建阶段不做公式/变量校验，空 hybrid 模型可正常创建（需求 6）。

【API 实测】

| 请求 | 结果 |
|---|---|
| `POST /api/v1/mechanism-models` body `{"kind":"mixed",...}` | **400** `{"code":1,"msg":"模型种类非法：mixed，仅支持 mechanism / hybrid","data":null}` |
| `POST` 不传 kind | **200**，响应 `kind = "mechanism"` |
| 直接查库 `mechanism_models JOIN model_registry` | `model_kind = mechanism`，`registry_kind = mechanism`（一致） |

---

## 四、e2e 实际点击结果（真实页面）

| 步骤 | 实际动作 | 结果 |
|---|---|---|
| 1 | 打开 `/mechanism-models` → 点 **「新建模型」** | 对话框打开，共 **4 个下拉**；「模型种类」默认显示 **普通机理模型** |
| 2 | 模型种类选 **「混合模型（机理 + LLM）」**，填编号 `MM-HYB-622449`、名称 `E2E混合模型 622449`、工序选第一项 | 机型类型自动变为「混合模型」 |
| 3 | 点 **「创建」** | toast **`创建成功`**，模型创建成功 |
| 4 | 列表页点该行 **「详情」** | 详情页顶部出现 **`hybrid 组合` 徽标**，「组合编排」Tab **直接可见**（未调 API） |
| 5 | 切 **「组合编排」**，子机理模型选 `MM-BOF-310618 · 转炉吹炼…`，别名填 `e2e-hybrid-622449`，点 **「保存组合编排」** | toast **`组合编排已保存`**（配置不依赖真实 LLM，仅保存 plan） |
| 6 | 返回列表页 | 该行名称后显示 **`hybrid 组合`** 徽标 |
| 7 | 回归：再建普通模型 `MM-HYB-632177`（不选种类）→ 打开详情 | **没有「组合编排」Tab**（与旧行为一致） |
| 8 | 已有 hybrid 模型（列表中 `三期E2E-机理+LLM组合模型`） | 列表同样显示 hybrid 徽标；详情行为未变（Tab 条件仍为 `kind==='hybrid'`） |

---

## 五、截图（绝对路径）

- `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-hybrid-create-dialog.png`
  —— 新建对话框：模型种类默认「普通机理模型」+ 说明文案
- `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-hybrid-create-detail.png`
  —— 创建后详情页：`hybrid 组合` 徽标、组合编排 Tab 选中、子模型/别名已填、toast `组合编排已保存`
- `d:\资料\部署\ai_openEuler_remotedb\AgentPlatform_openEuler_RemoteDB\app\test-results\ui-hybrid-list.png`
  —— 列表页：新建的 hybrid 行显示 `hybrid 组合` 徽标（截图时该临时模型尚在，已在验证后删除）

---

## 六、构建、测试与服务进程

| 项 | 结果 |
|---|---|
| `pnpm ts-check` | 退出码 **0** |
| `pnpm test` | **202 passed / 0 failed**（新增 3 条 kind 单测均通过） |
| `pnpm build:standalone` | 成功；因旧服务占用 standalone 目录，按既有方式先停服、删除 `.next/standalone` 再构建 |
| 启动方式 | 既有 `app/logs/start-standalone.ps1`，WMI 分离启动（避免随终端结束被回收） |
| 当前进程链 | `powershell.exe 20820`（parent 6548）→ `node 3580`（`scripts/start-standalone.mjs`）→ `node 3844`（`.next/standalone/server.js`）；3000 端口 owner = **3844** |
| 访问地址 | http://localhost:3000 （`Network: http://0.0.0.0:3000`，`✓ Ready in 288ms`） |
| 错误日志 | `app/logs/standalone.err.log` = **0 字节** |
| 正常日志 | `app/logs/standalone.out.log`：`Ready`、`[scheduler] started (tick=60s)` |

---

## 七、清理与残留

- e2e 创建的 3 个临时模型（hybrid `MM-HYB-622449`、回归普通模型 `MM-HYB-632177`、API 默认 kind 模型）均已通过 API 删除（HTTP 200）。
- 复核：`keyword=MM-HYB` 查询 **0 条**；模型总数回到 **12**（验证前基线）。
- 临时 Playwright / 校验脚本已删除，`app/e2e/` 下无本次新增文件。
- 未 git commit。

---

## 八、剩余风险

1. **API 仍可改 kind**：界面无编辑入口，但 `PUT /api/v1/mechanism-models/{id}` 仍接受 `kind`。若需要「任何入口都不许改 kind」，需再收窄 `MODEL_UPDATABLE`，本次为遵守“最小改动”未动。
2. **组合编排只验证了保存**：使用不存在的 LLM 别名只保存 plan，未实际发起调用，因此未验证 hybrid 运行链路（该链路此前已单独验证过）。
3. **机理类型自动联动**是新增交互：选 hybrid 会覆盖用户已选的机理类型；若不希望联动，可去掉该行逻辑。
4. **构建流程依赖停服**：Next standalone 构建会清理 `.next/standalone`，服务运行期间直接构建会报 EPERM，需沿用“停服 → 删 standalone → 构建 → 启动”。
5. 服务为单实例、无进程守护；若宿主重启需重新执行启动脚本。
