# 内置公式引擎替换为「直接粘贴 Python 脚本」——方案 A（前端执行）/ 方案 B（服务端执行）对比分析

- 分析日期：2026-11-06
- 分析对象：`app/`（Next.js 16.1.1 App Router，standalone 产物，监听 3000）
- 结论性质：**基于现有代码的可行性核查 + 明确推荐**，不含代码改动
- 标注约定：`[核实]` = 已在代码/本机命令中确认；`[估算]` = 经验值，未在本目标环境实测；`[待实测]` = 必须在内网/目标机验证后才能定论

---

## 0. 结论摘要（先看这段）

**推荐：两者都不要原样落地；采用折中方案——保留内置公式引擎作为默认执行方式，新增「受限 Python 脚本」作为独立的服务端执行方式（新增 `execution_mode='python'`，或注册一个新的 runtime 类型），仅对确有需要的模型按版本启用。**

三条核心理由：

1. **方案 A 不是"换执行位置"，而是打断整条服务端调用链。** 现有 workflow 节点、Agent 工具、定时任务、灰度分流、漂移采样、调用记录、权限校验全部走 [invokeModel](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1413-L1585) 在服务端执行；前端执行后这些能力**没有可用的服务端结果**。
2. **方案 A 与现有数据源模型冲突。** `http` 数据源是在服务端用 `auth_ref` 指向的环境变量取密钥后发请求（[data-sources.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-sources.ts#L366-L373)）；浏览器要"结合数据源拿到的值"执行，就必须把凭据或代理结果交给浏览器，信任边界发生实质变化。
3. **直接删除公式引擎的代价被低估。** 公式引擎承担的不是"算数"，而是**发布前静态校验**：变量存在性、量纲一致性、输出覆盖、依赖环检测、语言白名单——这些都在 `publishVersion` 里作为**发布硬门槛**（[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1881-L1896)）。Python 脚本天然无法在发布前做等强度的静态校验。

折中最小的落地路径是**复用现有 runtime/调用记录基础设施**，而不是新造一套：新增脚本存储（版本级）+ `python` 执行方式 + 服务端沙箱执行器 + 发布前"语法/契约/冒烟"三级校验。详见第 7 节。

> 附带发现（建议优先修）：工作流"代码节点"UI 已经让用户选 **Python** 并填写代码（[config-panel.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/workflow/config-panel.tsx#L1331-L1361)、[types.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/types.ts#L299-L301)），但引擎侧是**桩实现，不执行任何真实代码**（[engine.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/workflows/engine.ts#L1423-L1448)）。也就是说"用户以为能跑 Python"的预期已经存在，这是比"公式换 Python"更早该补齐的缺口。

---

## 1. 现状基线（全部核实）

### 1.1 公式引擎真实能力边界

| 项 | 事实 | 依据 |
|---|---|---|
| 语法 | 仅数字、变量、`+ - * / % ^`、括号、白名单函数调用 | [parser.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/parser.ts#L1-L14) |
| 明确不支持 | 字符串、数组/矩阵、属性访问、赋值、语句分隔、循环、条件分支 | [parser.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/parser.ts#L2-L5) |
| 长度上限 | 2000 字符 | [parser.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/parser.ts#L23-L29) |
| 函数白名单 | 18 个：abs/min/max/mean/sum/sqrt/pow/exp/ln/log10/sin/cos/tan/round/ceil/floor/clamp/sign | [evaluator.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/evaluator.ts#L17-L42) |
| 变量类型 | 只接受有限数值；非数值变量仅在可转数字时参与计算 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1289-L1319) |
| 求值安全 | 纯 AST 解释，无 `eval`/`new Function`/动态 import | [evaluator.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/evaluator.ts#L1-L3) |
| 依赖拓扑 | 按输出变量引用关系做 DFS 排序，检测循环并报错 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1324-L1351) |
| 中间变量 | 每次求值把全部已算变量作为 `intermediate` 返回 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1368-L1411) |
| 量纲 | 表达式级量纲推导（`inferDimension`），加减同量纲、乘除合并、幂限整数 | [evaluator.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/evaluator.ts#L164-L280) |

### 1.2 执行与校验链路

- 调用入口两条：[invoke](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/mechanism-models/%5Bid%5D/invoke/route.ts#L1-L86)（已发布版本、写调用记录）、[test](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/mechanism-models/%5Bid%5D/versions/%5BversionId%5D/test/route.ts#L1-L72)（草稿可试算、写调用记录 `source=test`）。
- 执行方式在版本上区分：`execution_mode ∈ {formula, runtime, hybrid}`，运行期分支在 [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1461-L1528)；修改入口限制为 `formula|runtime`（[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L2061-L2076)）。
- 发布硬门槛：`publishVersion` 先跑 `validateVersion`，有 error 直接 400（[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1881-L1896)）。校验内容包括：未知变量、语言白名单、量纲与输出不一致、输出无公式、重复公式、依赖环（[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1068-L1209)）。
- 调用记录字段已具备观测能力：`runtime_type / http_status / error_code / raw_response / attempts / line_id / data_source_id`（[007 migration](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/migrations/007_mechanism_runtime_observability.sql#L13-L21)）。
- 前端**不做任何计算**：试算面板只是把输入与 `data_source_id` POST 给 `/test`，然后渲染 `outputs / output_meta / intermediate`（[page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-models/%5Bid%5D/page.tsx#L1975-L2030)）。公式编辑就是三个纯文本输入框（[page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-models/%5Bid%5D/page.tsx#L1317-L1412)）。

### 1.3 服务端已有的"可复用执行位"

| 复用点 | 现状 | 依据 |
|---|---|---|
| runtime 适配器注册表 | 已注册 `rest`、`grpc`；新增类型只需 `registerRuntimeAdapter` | [runtime/index.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L16-L52) |
| `container` 类型 | **类型联合里有，但没有适配器实现**，调用会抛 `UNKNOWN_RUNTIME_TYPE` | [types.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/types.ts#L10)、[runtime/index.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L37-L43) |
| runtime 调用编排 | 版本绑定 runtime 后统一走 `executeRuntimeVersion`，含超时/重试/输出映射/观测元信息 | [mechanism-runtime.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-runtime.ts#L125-L222) |
| 健康检查 / 测试连接 | `checkRuntime`、`testRuntimeConnection` 已抽象 | [mechanism-runtime.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-runtime.ts#L262-L369) |
| Node 内起子进程 / worker | **全仓 `src` 无 `child_process`、`worker_threads`、`vm` 隔离执行** | 全量检索结果为空 |
| 工作流代码节点 | 有 python/javascript 选项和代码编辑框，但执行是桩，不落地真实执行 | [engine.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/workflows/engine.ts#L1423-L1448) |

### 1.4 构建/部署事实

- standalone 只拷贝三样东西：`.next/static`、`public`、gRPC proto（[postbuild-standalone.mjs](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/postbuild-standalone.mjs#L19-L41)）。**任何需随前端分发的 wasm/解释器资产都要新增拷贝步骤。**
- Next 配置把 pg、grpc、unpdf、exceljs 等列为 server external（[next.config.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/next.config.ts#L4-L12)）；该机制**只作用于服务端**，客户端大体积库仍会进 bundle。
- 目标宿主的部署脚本只要求/检查 Node 20+，**未声明任何 Python 依赖**（[2_start_platform.sh](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/2_start_platform.sh#L38-L58)）。
- 本机实测（Windows 开发机，非目标 openEuler 机）：`node v24.19.0`、`python 3.14.6`、`py 3.14.6`；未检出 docker。`[核实：本机]`
- 迁移是全量重放、顺序执行、必须幂等（[db-init.mjs](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/db-init.mjs#L41-L73)）。

---

## 2. 方案 A：前端执行的可行性核查

### 2.1 浏览器里跑 Python 的现实选项

| 选项 | 机制 | 包体积（本机 npm 元数据/估算） | numpy / pandas / scipy | 能"粘贴即跑" | 结论 |
|---|---|---|---|---|---|
| **Pyodide**（CPython→WebAssembly） | 真 CPython 解释器 + 预编译 wheel | npm `pyodide` 解包 **13.9 MB**（`[核实：npm view]`，镜像返回版本串 `314.0.7` 需复核）；numpy/pandas/scipy 是**另外下载的 wheel**：numpy `[估算] 6–8 MB`、pandas `[估算] 12–15 MB`、scipy `[估算] 25–35 MB` | 支持（官方预编译包），但体积与内存随库线性上升 | 是 | 唯一能满足"科学计算 + 粘贴即跑"的选项 |
| **Brython**（Python→JS 解释器） | 浏览器里解释 Python 子集，转 JS 执行 | npm `brython` 解包 **9.45 MB**（`[核实：npm 元数据]`） | **不支持** C 扩展；无 numpy/pandas/scipy | 是 | 只适合纯逻辑脚本，无法覆盖"矩阵/数值"诉求 |
| **Transcrypt** | **构建期**把 Python 预编译成 JS | 生成产物随代码量增长 | 不支持 numpy/scipy | **否**（不能在运行期粘贴新脚本） | 不满足需求 |
| Skulpt | JS 实现的 Python 子集 | npm `skulpt` 解包 **26.5 MB**（`[核实：npm 元数据]`） | 不支持 | 是 | 性能与生态最弱，不建议 |
| WebContainers / StackBlitz | 浏览器内 Node 容器 | 需跨源隔离与网络 | 理论可行 | 是 | 内网 + COOP/COEP 约束，不建议 |

### 2.2 首次加载与运行成本 `[估算，需实测]`

- Pyodide 核心（wasm + stdlib）从**本机静态资源**加载：`1.5–4 s`（LAN）；从 CDN：`5–20 s`（受出口带宽/代理影响）。wasm 编译额外 `0.3–1.5 s`。
- `import numpy` 追加 `1–3 s`；`import pandas` 追加 `2–5 s`；`import scipy` 追加 `3–8 s`。
- 常驻内存：空解释器约 `60–100 MB`，加 numpy/pandas 后 `150–300 MB`；大矩阵会直接顶到浏览器内存上限。
- 结论：**首屏/首次试算的用户感知成本从"毫秒级接口"变成"秒级冷启动"**，必须放 Web Worker + 缓存，否则会卡主线程。

### 2.3 算力边界（关键判断）

- 简单循环 1000 次：毫秒级，**完全没问题**。
- 纯 Python 数值循环 `10^6` 次以上：`[估算]` 比原生 CPython 慢 2–10 倍，交互体验明显变差，应改用 numpy 向量化。
- 矩阵运算：numpy 在 wasm 里通常无多线程 BLAS，`[估算]` 比原生慢 2–10 倍；`1000×1000` 量级可接受（`[估算]` 百毫秒级），`5000×5000` 以上很可能内存/时间双爆。
- **硬性上限**：浏览器单标签内存、无真正的 CPU 配额、无法长时间后台运行（页面切走会被降频/回收）。因此**前端执行不适合批量、定时、工作流批量跑数**。

### 2.4 与 Next.js 16 App Router / standalone 的集成影响

- Pyodide **不能被打包进浏览器 bundle 正常解析**（wasm + 动态 fetch 资源）；只能在客户端组件里用 `useEffect` 动态 `import`，并把 `pyodide.asm.wasm`、`python_stdlib.zip`、`pyodide-lock.json`、各库 wheel **作为静态资源放在 `public/`**。
- 当前 standalone 产物只拷贝 `public`/`static`/`proto`（[postbuild-standalone.mjs](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/postbuild-standalone.mjs#L19-L41)）：**`public/` 方案天然可用**，但意味着仓库/制品体积增加 `13.9 MB + 库 wheel`，且内网必须允许浏览器直接下载这些静态文件。
- 若改走 CDN：内网大概率被墙，且违反"离线内网可用"。`[待实测：目标内网是否允许下载 wasm/是否可自托管]`
- 构建侧无致命阻塞，但会带来：客户端包体增长、首屏资源竞争、CSP（若启用）需放行 `wasm-unsafe-eval`。`[待实测：目标是否启用 CSP]`

### 2.5 方案 A 的结构性障碍（比性能更严重）

1. **数据源值拿不到**：`http` 数据源在服务端取数并用 `auth_ref` 解析密钥（[data-sources.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-sources.ts#L366-L373)、[auth 解析](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/auth.ts)）。浏览器直连会同时踩 CORS 与**密钥下发**两条红线；退化为"服务端代理取数、前端只算"，那执行链仍然是混合的，收益大幅缩水。
2. **服务端链路断掉**：workflow 节点、Agent 工具（`mcp_tools`）、定时调度、漂移采样、灰度分流全部依赖 `invokeModel` 的返回值（[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1413-L1585)、[mechanism-tools.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-tools.ts#L208-L271)）。前端执行后，这些场景要么无法运行，要么只能拿"用户上报的结果"。
3. **调用记录不可信**：`mechanism_model_invocations` 是服务端事实来源；前端执行只能靠客户端 POST 回结果，`source/inputs/latency` 均可伪造，漂移/指标/审计随之失真。
4. **校验无法前置**：发布前的静态校验只能退化为"前端格式检查"，服务端无法确认脚本内容与运行结果一致。

---

## 3. 方案 B：服务端执行的可行性核查

### 3.1 三种落地形态

| 形态 | 启动开销 `[估算]` | 并发模型 | 超时/资源限制手段 | 隔离强度 | 运维成本 |
|---|---|---|---|---|---|
| **同进程内嵌解释器**（若有 Python-in-Node 绑定） | 最低 | 受 Node 事件循环限制 | 弱（无法强杀） | **无隔离，等价于给任意代码 DB/ENV 权限** | 低但**不可接受** |
| **`child_process` + 本地解释器**，每次一进程 | `50–150 ms`（CPython 冷启动）+ `100–300 ms`（numpy）+ `300–800 ms`（pandas） | 进程数 = 并发数，需自建信号量 | `spawn` + `kill` 超时、`ulimit -t/-v`（Linux）、stdin/stdout 尺寸上限 | 中（同用户同环境时仅"逻辑隔离"） | 中：需预装 Python + 固定依赖 |
| **常驻 Python worker 池**（stdin/stdout JSON 管道） | 首次 `50–150 ms`，之后 `1–5 ms` | 固定 N 个 worker，排队 | 请求级 watchdog + 进程级重启；共享进程有状态泄漏风险 | 中低（多请求共享进程） | 中 |
| **容器/沙箱逐次执行**（Docker/nsjail/bubblewrap/firejail） | `100 ms–1 s+` | 受容器并发上限 | `--network none`、只读挂载、cgroup CPU/内存、`--pids-limit`、超时 `stop` | **高** | 高：需 Docker/root 或内核 capability；`[待实测]` 目标机是否具备 |
| **独立执行服务**（独立进程 + HTTP/gRPC，由平台按 runtime 调用） | 服务常驻，单次 `1–50 ms` | 服务内自管队列/worker | 由该服务实施全部限制 + 平台侧 `timeout_ms` | 高（可整体容器化） | 中高：新增部署单元、健康检查、版本升级 |

### 3.2 现有代码里可复用的部分（这是方案 B 的真正优势）

- **版本级 `execution_mode` / `runtime_id` / `runtime_config` 已经存在**（[006 migration](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/migrations/006_mechanism_models.sql#L117-L135)），新增一种执行方式不需要改表结构主体。
- **runtime 调用契约已统一**：超时（`timeout_ms`）、重试（`retries`）、输出映射（`response_mapping`）、错误码（`TIMEOUT/HTTP_ERROR/INVALID_RESPONSE/MISSING_OUTPUT`）、脱敏原始响应（[mechanism-runtime.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-runtime.ts#L125-L222)）。
- **调用记录/灰度/漂移/工作流/Agent 工具全部通过 `invokeModel` 汇聚**，只要新执行方式挂在 `invokeModel` 分支上，这些能力**零改动继承**（[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1461-L1528)）。
- **健康检查/测试连接已有抽象**，新 runtime 类型接上即可（[mechanism-runtime.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-runtime.ts#L262-L369)）。
- **"运行方式"页已经能选 runtime 并编辑 `runtime_config`**（[page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-models/%5Bid%5D/page.tsx#L1548-L1637)），前端只需加脚本编辑区。

### 3.3 方案 B 的主要代价

- 宿主必须新增 Python 运行时与固定依赖（离线 wheelhouse），`2_start_platform.sh` 的"只依赖 Node"的部署假设被打破（[2_start_platform.sh](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/2_start_platform.sh#L38-L58)）。
- 沙箱隔离要么依赖 Docker/nsjail（目标机能力未知），要么退化为"独立用户 + ulimit + 无网络命名空间"，安全强度有折扣。
- 单实例 standalone（无队列）需要自建并发上限，否则一次批量调用会把宿主打满。

---

## 4. 逐维度对比

| 维度 | 方案 A 前端执行 | 方案 B 服务端执行 |
|---|---|---|
| **安全性（任意代码执行面）** | 代码在**用户自己的浏览器**执行，服务端无 RCE；但任何能打开页面的人都能改脚本，**结果不可信** | 必须独立进程/沙箱；同进程内嵌 = 把 DB 连接串与 env 密钥暴露给任意脚本，**不可接受** |
| **数据外泄 / 密钥** | 数据源凭据必须下发浏览器或做服务端代理 → **密钥暴露面显著扩大**；数据可被浏览器插件/控制台读取 | 密钥留在服务端 `auth_ref`，脚本默认不允许读 env；可禁网络 |
| **可复现性** | 依赖浏览器引擎、Pyodide 版本、可用内存；用户可随时改脚本，"跑的是哪一版"无法证明 | 镜像 + 依赖锁 + 脚本 hash 入库 → 可复现、可审计 |
| **依赖管理** | 只能用 Pyodide 预编译 wheel；内网需自建 wheel 静态源；版本随前端资产发布；不能 `pip install` | `requirements.txt` + 固定镜像 + 离线 wheelhouse；版本可锁、可按模型隔离 |
| **性能 / 延迟** | 首次 `1.5–20 s` 冷启动；之后本地计算无网络往返；大矩阵受浏览器内存限制 | 冷启动 `50 ms–1 s`；常驻池 `1–5 ms`；可纵向扩容做大批量 |
| **可扩展性（并发/大计算）** | 并发 = 用户浏览器，天然分散但**不可编排**；不能定时/批量/工作流 | 队列 + worker 池 + 容器水平扩容；单实例需限流 |
| **可观测性（错误/日志/落库）** | 只能靠前端上报；控制台错误拿不到；调用记录可伪造 | 复用 `runtime_type/http_status/error_code/raw_response/attempts/latency_ms`，可落 `exit_code`/`stderr` 摘要 |
| **与现有能力冲突面** | **破坏**：发布前静态校验、量纲校验、依赖拓扑、`intermediate`、workflow 节点、Agent 工具、定时、漂移、灰度、服务端鉴权 | **兼容**：仅"静态校验强度"下降（见第 5 节） |
| **运维/部署复杂度** | 需分发 wasm/wheel 静态资产、浏览器兼容性矩阵、离线包校验 | 需 Python 运行时/沙箱/资源限制/镜像升级；但可整体容器化 |
| **离线 / 内网可用性** | 可行但必须自托管 13.9 MB 核心 + 各库 wheel；`[待实测]` 目标浏览器与静态资源策略 | 可行但需预装解释器与离线 wheelhouse；`[待实测]` 目标机是否有 Python、是否有 Docker/nsjail |

---

## 5. 改造影响清单

### 5.1 方案 A（前端执行）需要动的模块

| 模块 | 改动 | 依据/位置 |
|---|---|---|
| 数据模型 | `mechanism_model_formulas.expression` 语义变为脚本全文；需新增 `script_lang`/`script_hash`/`script_size`；历史公式需保留只读或做双读 | [006 migration](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/migrations/006_mechanism_models.sql#L176-L193) |
| 校验逻辑 | `validateVersion` 的公式解析/量纲/依赖环/未知变量全部失效，需改为"前端格式检查 + 服务端仅存文本"；`publishVersion` 失去硬门槛 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1017-L1235) |
| 执行入口 | `/test`、`/invoke` 需要改为"返回数据源值 + 由前端算 + 前端回传结果"；`executeVersion` 与服务端调用链弱化 | [test route](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/mechanism-models/%5Bid%5D/versions/%5BversionId%5D/test/route.ts#L31-L68)、[invoke route](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/mechanism-models/%5Bid%5D/invoke/route.ts#L32-L83) |
| 调用记录 | 新增 `engine='browser'`、`reported_by`、`client_result_hash`；`inputs/outputs/latency` 可信度下降；漂移回填不能用 | [007 migration](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/migrations/007_mechanism_runtime_observability.sql#L13-L21)、[mechanism-drift.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-drift.ts#L501-L545) |
| 前端交互 | 脚本编辑器（Monaco/CodeMirror）、Pyodide Worker、依赖库勾选、加载进度与失败回退 | [page.tsx 公式页](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-models/%5Bid%5D/page.tsx#L1317-L1412) |
| 构建产物 | `public/pyodide/*` 静态资产；standalone 需确认资产随制品分发；客户端包体与 CSP 调整 | [postbuild](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/postbuild-standalone.mjs#L19-L41)、[next.config.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/next.config.ts#L4-L12) |

### 5.2 方案 B（服务端执行）需要动的模块

| 模块 | 改动 | 依据/位置 |
|---|---|---|
| 数据模型 | 新增 `mechanism_model_scripts`（version_id, language, source, entry, sha256, size, created_at）或版本级 `script_source` 列；幂等 `IF NOT EXISTS` | 迁移约定（[db-init.mjs](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/db-init.mjs#L41-L73)） |
| 校验逻辑 | `validateVersion` 增加"脚本语法检查 + 输出契约检查 + 冒烟运行"；公式相关分支保留但只在 `execution_mode='formula'` 时启用；发布门槛改为"三级校验" | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1017-L1235)、[publish](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1881-L1896) |
| 执行入口 | `invokeModel`/`testVersion` 增加 python 分支；或复用 runtime：注册新适配器并让 `runtime_config` 指向脚本 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1461-L1528)、[runtime/index.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L16-L52) |
| 调用记录 | `runtime_type='python'`，新增 `exit_code`、`stderr_summary`、`script_hash`（沿用既有观测字段） | [007 migration](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/migrations/007_mechanism_runtime_observability.sql#L13-L21) |
| 前端交互 | "运行方式"新增 Python 选项 + 脚本编辑区 + "静态检查"按钮；试算面板复用，展示 stdout/错误位置 | [page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-models/%5Bid%5D/page.tsx#L1548-L1637) |
| 构建产物 | 若用独立服务/容器：新增部署单元与健康检查；若用本机解释器：依赖预装 + 版本锁定 | [2_start_platform.sh](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/2_start_platform.sh#L38-L70) |

### 5.3 现有能力削弱/失效矩阵

| 能力 | 现状承载点 | 方案 A | 方案 B |
|---|---|---|---|
| 量纲校验（表达式级推导） | `inferDimension` + `validateVersion` | **失效**（无法静态推导脚本） | **大部分失效**；只能做"输出变量声明量纲 vs 运行值换算"的弱校验 |
| 公式依赖拓扑排序/环检测 | `orderFormulaEvaluation` + 校验 | **失效**（脚本内部依赖不可见） | **失效**，需改为"输出必须在一次运行内自洽" |
| `intermediate` 中间变量输出 | `executeVersion` 全量变量快照；hybrid 模板可用 `{{mechanism.intermediate.X}}` | **不可靠**（需脚本自行上报，且可伪造） | **可保留**（约定脚本显式返回 `intermediate` 字典） |
| 发布前静态校验 | `publishVersion` → `validateVersion` | **降级为文本格式检查** | **降级**为语法 + 契约 + 冒烟（仍弱于公式引擎） |
| 版本 diff | `mechanism-diff.ts` 按公式逐行比对 | 退化为**整段文本 diff** | 可做"文本 diff + hash + 输出契约 diff" |
| 灰度 / 产线绑定 / 回滚 | `resolveVersionForInvocation` + gray | **失效**（服务端拿不到结果） | **不受影响** |
| 工作流节点 / Agent 工具 / 定时 / MCP | `invokeModel` 统一链路 | **失效** | **不受影响** |
| 权限（写权限/调用权限） | `ensureCanWrite` + `authGuard` | **可绕过**（客户端执行） | **不受影响** |
| 调用记录 / 审计 | `recordInvocation` + `recordAudit` | **可信度归零** | **不受影响**，可加脚本 hash |
| 漂移采样 / 指标 | `mechanism-drift.ts` / `mechanism-metrics.ts` | **失效**（无可信预测值） | **不受影响** |
| 数据源（http/manual/workflow） | `resolveDataSourceInputs` | 需代理或暴露凭据 | **不受影响** |

---

## 6. 安全底线建议

### 6.1 通用最小约束（A/B 都必须满足）

| 约束 | 建议值 | 说明 |
|---|---|---|
| 脚本大小上限 | ≤ 64 KB | 落库前拦截；超限 400 |
| 输入/输出载荷上限 | stdin JSON ≤ 1 MB；stdout ≤ 1 MB（截断并记录） | 防内存放大 |
| 执行时间上限 | 试算 ≤ 5 s，正式调用 ≤ 10 s（可配） | 超时强杀进程树，错误码 `TIMEOUT` |
| CPU / 内存上限 | 1 核；内存 ≤ 256 MB（cgroup 或 `ulimit -v`） | 超限 `OOM`/`RESOURCE_LIMIT` |
| 网络 | **禁止**（`--network none` / `unshare -n` / 出站防火墙默认拒绝） | 防数据外泄与横向移动 |
| 文件系统 | 只读根 + 单一可写临时目录（< 10 MB），执行后销毁 | 禁止读宿主文件/密钥文件 |
| 进程 | 非 root、无 `CAP_SYS_ADMIN`、`--pids-limit` 限制 | 防 fork 炸弹 |
| 环境变量 | **不继承宿主 env**，只注入白名单（路径、locale、随机 seed） | 防 DB 连接串/`auth_ref` 泄漏 |
| 参数白名单 | 仅允许版本变量表声明的 input/parameter 进入 | 与现有变量校验一致 |
| 审计留痕 | 脚本 sha256 + 全文快照（不可变）+ 调用者 + 输入摘要 + 输出 + 退出码 + 耗时 | 满足"跑的是哪一版" |
| 限流 | 按用户/按模型 QPS 与并发上限 | 单实例 standalone 必须做 |

> 明确的工程判断：**"禁用 `os/sys/subprocess/socket/ctypes` 的内置函数黑名单"只是纵深防御，不是安全边界**。Python 的对象反射可以绕过 builtins 限制，因此真正的隔离必须靠进程 + OS/容器边界。

### 6.2 方案 A 的信任边界变化（必须写进产品说明）

- 前端执行语义 = **"把平台生成的代码交给用户自己的浏览器"**。由此产生四个不可逆结论：
  1. 用户**看得到、改得了、可跳过**任何脚本与校验；
  2. 服务端**无法确认**实际执行的是哪段代码、结果是否由它产生；
  3. 任何为了"让前端算得出来"而下发的数据源值/凭据，等于**向终端用户公开**；
  4. 调用记录、漂移、审计从"事实"降级为"客户端自述"。
- 因此若坚持 A，只能定位为**"个人计算器/预览器"**，不能作为生产模型的执行方式；且必须与"服务端权威结果"明确区分（例如结果打 `untrusted` 标记、禁止写入漂移与灰度）。

---

## 7. 推荐结论与最小落地路径

### 7.1 推荐

**推荐：保留公式引擎（默认）+ 新增「受限 Python」服务端执行方式（方案 B 的受控子集），不采用方案 A。**

理由排序：

1. **能力连续性**：只有服务端执行能保住 workflow / Agent 工具 / 定时 / 漂移 / 灰度 / 权限 / 调用记录这条已经建成的链路（全部经由 `invokeModel`）。
2. **安全可控**：密钥与数据源不出服务端；沙箱规则可集中实施与审计。
3. **改造面最小**：复用已有的 `execution_mode`、runtime 契约、观测字段与"运行方式"页；不需要 new 一套执行框架。
4. **可回退**：按版本/按模型开关，历史公式模型完全不受影响；一旦脚本方案出问题，改回 `formula` 即可。
5. **A 的收益被高估**：前端执行的"省服务器"收益，在"必须服务端记录 + 必须服务端取数据源值"的约束下会被抵消，却换来一串能力失效。

### 7.2 最小落地路径（建议按序）

**Step 0（决策前置，1 天）**
- 先确认"公式写不出来的到底是什么"：是缺函数、缺矩阵、缺分支循环，还是缺第三方库？
- 如果只是缺函数/缺组合，**优先扩展公式引擎白名单函数**（成本远低于引入 Python）。`[建议]`

**Step 1（数据与契约，1–2 天）**
- 新增幂等迁移：`mechanism_model_scripts(version_id, language, source, entry, sha256, size)`，`UNIQUE(version_id, language)`。
- 约定脚本契约：从 stdin 读 `{inputs, params}` JSON，向 stdout 写 `{outputs:{code:number}, intermediate?:{...}}`；非零退出码视为失败。
- 版本表增加 `execution_mode='python'` 允许值（同时放开 `setVersionRuntime` 的白名单，[mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L2061-L2076)）。

**Step 2（执行器，3–5 天）**
- 新增 `app/src/lib/python-runtime.ts`：`spawn` 本地解释器（或调用 loopback 常驻服务），强制 stdin/stdout 契约、`timeout` 强杀、不继承 env、工作目录为临时目录、输出截断。
- 在 `invokeModel` / `testVersion` 增加 `execution_mode==='python'` 分支；`recordInvocation` 写 `runtime_type='python'`、`attempts`、`latency_ms`，新增 `exit_code`/`script_hash`。
- 执行前读脚本并校验 sha256 与版本绑定，防"存的与跑的不一致"。

**Step 3（发布门槛，2–3 天）**
- `validateVersion` 增加三条：`py_compile` 语法检查（沙箱内、1 s 超时）、输出契约检查（声明 outputs 必须全部出现）、冒烟运行（用变量默认值或样本输入跑一次，失败即 error）。
- **保留**变量表校验（编码/方向/必填/范围/枚举）与量纲字段，但把"表达式量纲推导"标为不适用于 python 版本，并在校验结果里明确提示（避免用户误以为还有量纲保护）。

**Step 4（前端，2–3 天）**
- "运行方式"增加 `Python 脚本` 选项；新增脚本编辑区（先复用 Textarea 即可）+ "静态检查"按钮 → 调 `/validate`。
- 试算面板不动；把 `stderr` 摘要与退出码展示出来。
- 公式页对 `python` 版本禁用/隐藏，避免两套定义并存造成歧义。

**Step 5（沙箱与运维，视目标机能力）**
- 若允许容器：Python 执行器整体容器化（`--network none`、只读根、cgroup 限制）。
- 若不允许：独立非 root 用户 + `ulimit` + 临时目录 + 出站默认拒绝；并在文档中**明确标注隔离强度低于容器**。
- 补 `2_start_platform.sh` 的前置检查（Python 版本、离线 wheelhouse 存在性）。

**Step 6（顺带修复）**
- 工作流 code 节点：把桩实现接到同一个执行器（至少先支持 javascript 受限子集或明确"暂不支持"提示）。当前 UI 已提供 Python 选项但不执行，是**误导性最强的一处**（[engine.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/workflows/engine.ts#L1429-L1430)）。

**验收口径**
- 同一脚本在服务端重复 100 次结果一致（含随机 seed 固定）。
- 脚本试图 `import socket` / 读 `/etc/passwd` / 死循环三种用例分别被"拒绝/失败/超时"捕获且不产生残留进程。
- 发布被拦：语法错误、缺输出、跑不通三类各返回明确 error code。
- 历史 formula 模型回归：试算数值与调用记录不变。

### 7.3 可选替代（如果目标只是"更强的表达力"）

- 扩展公式引擎：增加数组/矩阵常量、`if` 三元、`sumproduct` 之类白名单函数——**不改变安全模型、不破坏校验**，是当前架构下性价比最高的演进。`[建议优先评估]`

---

## 8. 风险与未验证项

### 8.1 已代码核实（可作为结论依据）

- 公式 DSL 的语法/长度/函数白名单/无 eval。
- `publishVersion` 以 `validateVersion` 为硬门槛，含量纲与依赖环。
- `intermediate` 是真实对外能力（hybrid 模板可引用）。
- 前端不做计算，试算与调用都走服务端 API。
- runtime 只注册 `rest`/`grpc`，`container` 是空位。
- 全仓无 `child_process`/`worker_threads`/隔离执行；code 节点是桩。
- standalone 只拷贝 `public`/`static`/`proto`。
- 部署脚本只要求 Node，未含 Python 依赖。
- 数据源 http 取数在服务端、密钥来自环境变量引用。
- 本机：Node 24.19.0、Python 3.14.6；未检出 docker。
- npm 元数据：pyodide 解包 13.9 MB、brython 9.45 MB、skulpt 26.5 MB。

### 8.2 估算（必须在目标环境实测才能定稿）

- Pyodide 首次加载 1.5–4 s（本地）/ 5–20 s（CDN）；各大库 import 1–8 s；内存 60–300 MB。
- numpy/pandas/scipy wasm wheel 体积 `6–8 / 12–15 / 25–35 MB`。
- CPython 冷启动 50–150 ms；numpy 导入 100–300 ms；pandas 300–800 ms；容器启动 100 ms–1 s。
- Pyodide 数值性能比原生慢 2–10 倍；1000×1000 矩阵百毫秒级，5000×5000 量级不可行。

### 8.3 待实测（决定方案能否成立的关键未知）

1. **目标内网浏览器能否下载/自托管 Pyodide wasm 与 wheel**（决定 A 是否完全不可行）。
2. **目标 openEuler 宿主是否装有 Python 3.x、版本是多少、能否离线安装依赖**（决定 B 的形态）。
3. **目标宿主是否具备 Docker / nsjail / bubblewrap、是否允许 `unshare -n`**（决定 B 的隔离强度）。
4. **standalone 单实例下的并发压力**：现有系统无队列，需实测脚本执行峰值对 3000 端口服务的影响。
5. **Pyodide npm 版本串异常**（本机镜像返回 `314.0.7`），需确认官方版本与资源哈希，避免引入不可信制品。
6. 前端是否启用 CSP（影响 wasm 加载）；浏览器最低版本要求（Safari 对 wasm 内存上限更严格）。

### 8.4 残余风险（两方案都存在）

- 量纲体系在脚本方案下**无法等价保留**，属于能力净损失，需要产品层明确接受。
- 脚本方案会引入"脚本 + 变量表"两处事实来源，若不做 sha256 绑定，容易出现"改脚本未发布/改变量未同步"。
- 若最终选择独立执行服务，等于**新增一个可被任意脚本调用的高权限计算单元**，其自身补丁与升级必须纳入运维节奏。

---

## 9. 证据索引（按主题）

| 主题 | 文件 | 关键行 |
|---|---|---|
| 公式语法与限制 | [parser.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/parser.ts) | 2–5、23–29、80–173 |
| 函数白名单与量纲推导 | [evaluator.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/formula/evaluator.ts) | 17–42、164–280 |
| 变量数值化与单位换算 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts) | 1245–1322 |
| 拓扑排序与执行 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts) | 1324–1411 |
| 校验与发布门槛 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts) | 1017–1235、1881–1896 |
| 执行方式分支 | [mechanism.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts) | 1461–1528、2061–2076 |
| runtime 契约与适配器 | [mechanism-runtime.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-runtime.ts)、[runtime/index.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts) | 125–222、262–369；16–52 |
| 调用记录字段 | [006](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/migrations/006_mechanism_models.sql)、[007](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/migrations/007_mechanism_runtime_observability.sql) | 239–269；13–21 |
| 前端试算与公式编辑 | [page.tsx](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/mechanism-models/%5Bid%5D/page.tsx) | 1317–1412、1947–2030 |
| 工作流 code 节点桩 | [engine.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/workflows/engine.ts) | 1423–1448 |
| 工作流节点类型定义 | [types.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/types.ts) | 299–301 |
| 数据源服务端取数与密钥 | [data-sources.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/data-sources.ts) | 301–424 |
| 构建与 standalone | [next.config.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/next.config.ts)、[postbuild-standalone.mjs](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/postbuild-standalone.mjs) | 4–12；19–41 |
| 部署依赖假设 | [2_start_platform.sh](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/2_start_platform.sh) | 38–70 |
| 迁移重放机制 | [db-init.mjs](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/db-init.mjs) | 41–73 |
