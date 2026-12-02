# 方案 B（Python 脚本在服务端执行）落地形态横向对比

- 分析日期：2026-11-09
- 分析对象：`app/`（Next.js 16 App Router，standalone 产物，默认 3000 端口）
- 分析基准：**现有代码事实**——`code-exec.ts` 的能力探测与执行实现、`runtime/index.ts` 的适配器注册模式、`invokeModel` 的执行方式分流点
- 标注约定：
  - `[核实]` = 已在本仓库代码 / 本机命令中确认
  - `[实测]` = 已在本机真实跑过并取得数值（会注明是否含 HTTP / DB 开销）
  - `[估算]` = 经验值或按依赖体积推算，**未在目标环境实测**
  - `[待实测]` = 必须在目标 openEuler 机器上验证后才能定论
  - `[已确认：用户提供]` = 2026-11-09 由用户反馈的目标机能力，尚未在本机复现

> 本报告已按目标机能力收敛为**可执行方案**：形态排序见 §8，落地配置见 §9，平台改造见 §10，本机/目标机验证边界见 §11，服务+bwrap 与 oneshot 容器的取舍见 §12。

---

## 0. 结论摘要（先看这段）

**最终推荐（2026-11-09 目标机能力确认后）：**主路径 = **独立执行服务（形态 5）+ bubblewrap（形态 4）**；过渡 = P1 先把 bwrap 直接接进 `code-exec.ts` 的 `buildCommand`（最快拿到真隔离，后续原样搬进服务）；**Docker（形态 3）降为有条件备选（P3）**；形态 1 + rlimit 作为 bwrap / SELinux 不可用时的显式回退。

三条基于代码与目标机事实的判断依据：

1. **形态 1 已落地，且在目标机 Linux 上断网能力会真实生效。** `unshare -n true` 已确认成功，因此 `probeCapabilities` 应返回 `networkIsolation=true`，执行时自动走 `unshare -n`（[code-exec.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L468-L476)、[L580-L582](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L580-L582)）。它仍然缺 **CPU 配额、进程数上限、只读根**；CPU/进程数可用 `sh -c 'ulimit -t …; ulimit -u …'` 低成本补齐，只读根必须靠形态 4 / 3。
2. **形态 4（bubblewrap）现在是性价比最高的强隔离路径。** 已确认 `bubblewrap` 可安装、user namespace 可用（`unshare -n` 成功即佐证）、cgroup 可升级 v2——这三点正好是 bwrap + rlimit 的三大前置。改造面只动 `buildCommand` 与能力探测，stdout/stderr/超时/退出码逻辑零改动。
3. **形态 5 的"零改造"是误读，输出契约是硬阻塞。** 现有 `outputs: Record<string, number>`（[types.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/types.ts#L127-L136)）与 `parseRuntimeOutputs` 的数值化（[rest.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/rest.ts#L77-L109)）会把对象输出判成 `MISSING_OUTPUT / INVALID_RESPONSE`；且 `checkRuntimeHealth` 只认 `rest` / `grpc`（[runtime/index.ts](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L70-L104)）。形态 5 作为最终主路径（P2），落地时必须同步扩展契约；只做工作流 code 节点时不走 runtime，因此不触发该扩展。

### 0.1 目标机能力确认结果（`[已确认：用户提供]`，2026-11-09）

| 能力项 | 结论 | 对方案的影响 |
|---|---|---|
| `python3` | 可安装 | 形态 1 / 2 / 4 / 5 / 7 均成立 |
| `pip` | 可用，但**无法提供离线 wheelhouse** | 依赖必须在部署或镜像构建阶段联网安装并固化（venv 或 dnf 系统包）；运行期沙箱仍然无网 |
| `docker` | 可安装 | 形态 3 从"未知/不可用"变为"可选"，但需确认 daemon 权限与镜像构建期联网条件 |
| `bubblewrap` | 可安装 | 形态 4 成为 P1 过渡实现（强隔离引擎），最终原样搬进形态 5 服务 |
| cgroup | 可升级 v2 | `MemoryMax` / `CPUQuota` / `TasksMax` 可用；bwrap 外层套 `systemd-run --scope` 可获得 cgroup 级限制 |
| SELinux | 可为 enforcing | **新增风险点**：bwrap 的 `--ro-bind` 最小集合、`--proc`、`--dev` 与 docker bind mount 可能被 label 策略拒绝，需实测并按最小 bind 集合收敛 |
| `unshare -n` | 成功 | 形态 1 的 `networkIsolation` 在目标机应为 `true`（仍需用 `getSandboxCapabilities()` 复核） |

> 结论性修正：初稿把"Docker 是否存在"当作形态 3 的最大风险、把 systemd 加固当作无 Docker 时的替代；现在 **Docker 可装但 bwrap 更轻**，因此形态 4 升为强隔离引擎（P1 过渡实现），形态 5 仍是最终主路径（P2 落位），形态 3 降为有条件备选（P3）；形态 1 + rlimit 作为显式回退。

---

## 1. 事实基线

### 1.1 形态 1 的现状（`code-exec.ts`）

| 维度 | 已实现事实 | 代码位置 | 边界说明 |
|---|---|---|---|
| 进程隔离 | 每次调用 `spawn` 一个解释器进程，`detached`（POSIX） | [L595-L601](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L595-L601) | 进程级隔离，但不是 OS 沙箱 |
| 工作目录 | `mkdtemp` 建独立目录，`cwd=workDir`，结束 `rm -rf` | [L759-L763](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L759-L763)、[L845-L847](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L845-L847) | cwd 隔离 ≠ 文件系统只读；未阻止访问宿主其它可读路径 |
| env 白名单 | 只注入 PATH/SystemRoot/locale 等 12 个键 + `TEMP/TMP/TMPDIR` 指向私有目录 | [L114-L145](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L114-L145) | 不继承 `DATABASE_URL` / `AUTH_SECRET` / `LITELLM_*` |
| 超时强杀 | wall-clock 超时 → `killTree` | [L611-L614](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L611-L614)、[L525-L550](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L525-L550) | Windows 用 `taskkill /T /F`；POSIX 用 `kill(-pid, SIGKILL)` |
| stdout 上限 | 默认 1 MiB，超限杀进程 → `CODE_OUTPUT_TOO_LARGE` | [L93-L96](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L93-L96)、[L616-L626](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L616-L626) | stderr 仅存 64 KB |
| 脚本大小 | 默认 128 KiB | [L104-L111](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L104-L111) | 保存期与运行期各校验一次 |
| 静态检查 | Python 走解释器内 `ast`（`PY_CHECKER`），解释器缺失降级文本规则；JS 走正则 | [L234-L380](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L234-L380) | **可被反射绕过**，只能当"拒绝明显危险写法"，不能当安全边界 |
| 断网 | Windows 恒 false；Linux 探测 `unshare -n true` | [L468-L476](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L468-L476) | 探测失败时如实标注，不假装已断网 |
| 内存限制 | Windows 恒 false；Linux `ulimit -v` 探测 + `sh -c` 包装 | [L477-L484](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L477-L484)、[L575-L579](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L575-L579) | `ulimit -v` 限地址空间，`[推断]` 对 numpy 多线程 / 大页分配可能误杀或失效 |
| CPU 限制 | **无**（只有 wall-clock 超时） | — | 一个死循环会吃满单核直到超时 |
| 进程数限制 | **无** | — | 无 `pids`/`NPROC` 约束 |
| 可观测 | stdout / stderr / duration / exitCode / signal / capabilities 全部落 `workflow_node_runs` 输出的 `__code_exec__` | [L851-L868](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L851-L868)、[engine.ts L600-L612](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/workflows/engine.ts#L600-L612) | 不新增 DDL |

> 关键路径事实：工作流 code 节点**直接调用 `executeCode`**（[engine.ts L1440-L1474](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/app/api/v1/workflows/engine.ts#L1440-L1474)），**不经过 `invokeModel`**。所以"换 code 节点的执行形态"与"机理模型版本走 runtime"是两条独立链路，不能混为一谈。

### 1.2 runtime 注册模式与 `invokeModel` 分流点（形态 3 / 5 的接入面）

| 事实 | 内容 | 依据 |
|---|---|---|
| 注册方式 | `registerRuntimeAdapter(adapter)` 按 `adapter.type.toLowerCase()` 入 Map | [runtime/index.ts L16-L21](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L16-L21) |
| 内置类型 | `rest`、`grpc` 已实现；`RuntimeType` 联合里**已有 `'container'`，但没有适配器** | [types.ts L10](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/types.ts#L10)、[runtime/index.ts L23-L35](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L23-L35) |
| 未知类型 | `getRuntimeAdapter` 抛 `RuntimeCallError('UNKNOWN_RUNTIME_TYPE')` | [runtime/index.ts L37-L43](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L37-L43) |
| 输出契约 | `outputs: Record<string, number>`，`rawResponse` 为脱敏截断后的字符串 | [types.ts L127-L136](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/types.ts#L127-L136) |
| 输出解析 | 按 `outputCodes` 逐个 `toNumeric`，缺失即 `MISSING_OUTPUT`；全无值即 `INVALID_RESPONSE` | [rest.ts L77-L109](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/rest.ts#L77-L109) |
| 超时/重试 | `timeoutMs` + AbortController；408/425/429/5xx 可重试，退避 `retryDelayMs * attempt` | [rest.ts L149-L260](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/rest.ts#L149-L260) |
| 健康检查 | 仅 `grpc` / `rest` 有分支，其它类型返回 `not_implemented` | [runtime/index.ts L70-L104](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/index.ts#L70-L104) |
| 版本绑定 | `executeRuntimeVersion` 要求 `runtime_id` 已绑定、`runtime.enabled !== false`，`runtime_config` 可覆盖 path/method/headers/timeout/retries/映射 | [mechanism-runtime.ts L125-L222](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism-runtime.ts#L125-L222) |
| 分流点 | `execution_mode === 'runtime'` → `executeRuntimeVersion`；`'hybrid'` → 另一分支；否则内嵌公式 | [mechanism.ts L1461-L1528](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1461-L1528) |
| 调用记录字段 | 成功/失败均写 `runtime_type / http_status / error_code / raw_response / attempts / latency_ms` | [mechanism.ts L1529-L1552](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1529-L1552)、[L1804-L1868](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1804-L1868) |
| 缺字段 | 记录表**没有** `stdout` / `stderr` / `exit_code` 列 | [mechanism.ts L1819-L1868](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L1819-L1868) |
| 执行方式变更 | 允许 `formula` / `runtime`；`hybrid` 走另一专用入口 | [mechanism.ts L2061-L2076](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L2061-L2076) |

> `[推断]` 结论：形态 3 / 5 若要通过 `invokeModel` 接入，除注册适配器外，**必须同时改**：① `RuntimeCallResult` 的输出类型（或新增专用结果类型）；② `checkRuntimeHealth` 的类型分支；③ 调用记录的 stdout/stderr/exit_code 落点（加列或塞进 `raw_response`）。这三处才是"改造面"的真实内容。

### 1.3 本机环境实测 `[实测：2026-11-09]`

| 项 | 结果 |
|---|---|
| OS | `win32` |
| Node | `v24.19.0` |
| Python | `3.14.6` |
| Docker | **未安装**（`docker --version` → CommandNotFoundException） |
| 沙箱能力探测 | `networkIsolation=false`、`memoryLimit=false`、`staticAnalysis=ast` |

任务 A 冒烟数值（针对 3000 standalone，**含 HTTP + DB + 工作流引擎开销，不是纯进程启动耗时**）：

| 场景 | 状态 | 结果 | 耗时 |
|---|---|---|---|
| 正常 Python 脚本 | success | `{"echo":"20","value":21}`，stderr 空 | 257 ms |
| 死循环 | failed | `[CODE_TIMEOUT] …>10000ms…` | 10124 ms |
| `import socket` | failed | `[CODE_REJECTED] 命中静态检查规则：import:socket（第 1 行）` | 未执行 |

---

## 2. 七种形态逐项对比

> 统一口径：隔离强度按「断网 / 内存 / CPU / 文件系统写 / 进程数」五项打分（✅=可强制、🟡=部分或依赖宿主机能力、❌=无法强制）。工作量单位为人日 `[估算]`，含实现 + 单测 + 联调，不含目标机部署与压测。

### 2.1 形态 1：每次调用 fork 一次性子进程（当前实现）

| 维度 | 判断 |
|---|---|
| 隔离强度 | 断网 🟡（Windows ❌ / **目标 Linux ✅**，`unshare -n` 已确认成功）；内存 🟡（Linux `ulimit -v` best-effort，Windows ❌）；CPU ❌（可加 `ulimit -t` 补 CPU 秒数上限）；文件系统写 🟡（cwd 私有目录，无只读根）；进程数 ❌（可加 `ulimit -u` 补） |
| 冷启动/单次开销 | `[估算]` CPython 进程 20–60 ms；`import numpy` +100–300 ms；`import pandas` +300–800 ms。`[实测]` 端到端 257 ms（简单脚本，含平台开销） |
| 并发模型 | 一请求一进程，进程数 = 并发数；Node 侧无队列、无信号量，`[核实]` 现有代码里没有任何并发闸门 |
| 资源回收 | 进程 `close` 即释放；临时目录 `finally` 清理；超时/超量走 `killTree` |
| 平台改造面 | **已落地**。只影响 code 节点；不动 `invokeModel`、不动 runtime 契约、不新增 DDL（观测塞在节点输出 JSON 里） |
| openEuler 适配 | 最好。`python3` 可安装；**`unshare -n true` 已确认成功**，断网能力在目标机可用；无 Docker 也成立。剩余风险：`ulimit -v` 对科学计算库可能不友好（可改用 cgroup `MemoryMax`） |
| 失败与僵尸 | 超时/超量都会杀进程树；POSIX 用 `detached` + 负 PID 杀组。**残留风险**：平台进程被强杀时，`detached` 子进程可能变孤儿；`[推断]` 需要启动时按临时目录前缀做一次清扫 |
| 可观测性 | 最好（相对其它轻量形态）：stdout/stderr/耗时/退出码/信号 + 能力矩阵全量落库 |
| 运维复杂度 | 低—中：只需宿主预装 Python 与依赖，但要跟平台版本一起升级 |
| 工作量 | 已完成；若补并发闸门 + rlimit + 孤儿清扫 + 能力矩阵展示，`[估算]` 2–3 人日 |

**适用结论**：作为默认基线。目标机上配合 `unshare -n` + `ulimit -t/-u/-v` 后，它能覆盖断网、CPU、进程数、内存（地址空间）四项；**只读根与 RSS 级内存仍必须靠形态 4 / 3**。

---

### 2.2 形态 2：常驻 worker 池（预热解释器，请求排队复用）

| 维度 | 判断 |
|---|---|
| 隔离强度 | 断网/内存/CPU/文件系统/进程数 **全面弱于形态 1**：进程复用意味着状态（模块全局、缓存、已打开 fd、内存碎片）跨请求残留；除非每个 worker 外面再套形态 3/4 |
| 冷启动/单次开销 | `[估算]` 首个请求 50–150 ms；之后 1–5 ms 往返；重量级 `import` 可预热摊销。这是它唯一的硬优势 |
| 并发模型 | 固定 N 个 worker + 请求队列；需要请求 ID、帧协议（JSON Line 或定长头）、单请求超时 |
| 资源回收 | 空闲超时回收、按"最大处理请求数"轮换重启（防泄漏）；**超时必须杀 worker 再拉起**，因为 Python 线程无法被安全中断 |
| 平台改造面 | 中：新增 supervisor 模块 + 协议层；code 节点换成"提交任务"；若要给机理模型用，还要新建 runtime 适配器（且同样受 `Record<string, number>` 输出契约限制） |
| openEuler 适配 | 好，无 Docker 依赖；但池放在 Next standalone 进程内会带来部署耦合（重启即丢池、无法独立扩容） |
| 失败与僵尸 | 需要一个常驻 supervisor 负责心跳、重启、回收；平台退出时必须显式 drain，否则 worker 变孤儿。`[推断]` 这是形态 2 最容易出问题的地方 |
| 可观测性 | 变差：多请求共享 stdout 需要帧化隔离；进程级退出码只在 worker 死亡时才有；单请求耗时需要在协议里回传 |
| 运维复杂度 | 中：多一个 supervisor 生命周期、协议版本、灰度升级 |
| 工作量 | `[估算]` 5–10 人日（作为独立 supervisor：supervisor + 协议 + 单测）；仅作为形态 5 服务内部池化时 3–5 人日 |

**适用结论**：不建议作为独立形态放在平台进程内。它的价值应该被**吸收进形态 5 的服务内部**（服务自己维护 worker 池），而不是让 Next 进程管一个池。

---

### 2.3 形态 3：每次调用起 oneshot 容器（`docker run --rm`）

| 维度 | 判断 |
|---|---|
| 隔离强度 | **最高（本地可选方案里）**：`--network none` 断网 ✅、`--memory/--memory-swap` 限内存 ✅、`--cpus` 限 CPU ✅、`--read-only` + `--tmpfs` 限文件系统写 ✅、`--pids-limit` 限进程数 ✅、`--cap-drop ALL` + `--user` + seccomp 进一步收敛 |
| 冷启动/单次开销 | `[估算]` 已本地有镜像时 300–800 ms（容器创建/命名空间/文件系统层 + Python 启动），远高于形态 1；镜像未预热时还要叠加拉取/导入时间 |
| 并发模型 | 容器数 = 并发数，必须自建信号量；docker daemon 本身是单点与提权面；高并发下容器创建是主要瓶颈 |
| 资源回收 | `--rm` 随进程退出删除；但平台崩溃/daemon 异常会留**悬挂容器**，需按 label 定期 `docker rm -f` 清扫 |
| 平台改造面 | 小—中：`buildCommand` 增加一个 Docker 分支即可（stdout/stderr/exitCode 解析逻辑完全复用）；若要给机理模型用，仍要解决"容器类型适配器 + 健康检查 + 非数值输出"三件事（`RuntimeType` 已有 `'container'` 但无实现） |
| openEuler 适配 | **已验证可安装 docker（用户提供）**；仍需确认 daemon 权限、镜像来源。**无离线 wheelhouse** 意味着镜像构建阶段的 `pip install` 必须能联网（或改用 dnf 系统包），"能否构建镜像"因此变成部署前置条件 |
| 失败与僵尸 | 需要三层兜底：超时 `docker kill` → `docker rm -f` → 定期按 label 清扫。`[推断]` 容器名冲突、daemon 卡死都会表现为"平台超时但容器还在跑" |
| 可观测性 | 好：退出码、stdout/stderr 都能拿到；容器内 OOM 可从 `--memory` 触发的 137 退出码区分（`[推断]` 需实测确认） |
| 运维复杂度 | 高：镜像供应链（离线导入/版本锁定/漏洞扫描）、daemon 权限、磁盘清理、并发配额 |
| 工作量 | `[估算]` 3–5 人日（仅 backend 分支 + 悬挂清扫）；镜像构建/导入流水线另计 2–3 人日，不含目标机验证 |

**适用结论**：容器运行时已确认可装，形态 3 从"不可用"变为"可选 backend"；但冷启动与镜像供应链成本高于 bwrap，优先级下调为 P3（有条件备选）。仍不建议作为唯一路径。

---

### 2.4 形态 4：Linux 沙箱包装同一进程（nsjail / bubblewrap / firejail）

| 维度 | 判断 |
|---|---|
| 隔离强度 | 接近容器：网络命名空间断网 ✅（`bwrap --unshare-net` / nsjail 网络禁用）、内存 ✅（cgroup 或 `RLIMIT_AS`）、CPU ✅（`RLIMIT_CPU` / cgroup `cpu.max`）、文件系统 ✅（只读 bind 根 + tmpfs 工作区）、进程数 ✅（`RLIMIT_NPROC` / `TasksMax`） |
| 冷启动/单次开销 | `[估算]` bubblewrap 10–40 ms；nsjail 20–60 ms；远低于容器，接近形态 1 |
| 并发模型 | 仍是"一请求一进程"，但单次更便宜；需要信号量控制并发，`[推断]` 这是最容易被忽略的一点 |
| 资源回收 | 命名空间随进程退出销毁；`--die-with-parent`（bwrap）可显著降低孤儿概率 |
| 平台改造面 | **最小**：只改 `buildCommand` 的包装前缀 + `probeCapabilities` 增加探测；stdout/stderr/超时/退出码逻辑**完全不动**；不新增 DDL |
| openEuler 适配 | **高（用户已确认可安装 bubblewrap）**；`unshare -n true` 成功佐证 user namespace 可用，这是 bwrap 最关键的前置。**SELinux enforcing 是新增风险点**：`--ro-bind` 最小集合与 `--proc/--dev` 可能触发 label 拒绝，需实测并按最小 bind 集合收敛（见 §2.4.1）；`nsjail` 仍需额外源 / `CAP_SYS_ADMIN`；`firejail` 是 setuid 二进制，不建议 |
| 失败与僵尸 | 与形态 1 相同的 `killTree` 即可；命名空间内 fork 出的孙进程会随命名空间销毁，`[推断]` 比裸进程更干净 |
| 可观测性 | 与形态 1 完全一致（同一对 pipe），这是它相对容器最大的工程优势 |
| 运维复杂度 | 中低：多一个二进制 + 一份策略配置；策略错误会表现为"脚本跑不起来"，需要好的错误提示 |
| 工作量 | `[估算]` 3–5 人日（探测 + 包装 + 回退 + 单测），SELinux 策略调优另算 |

**适用结论**：目标机能力确认后，**形态 4 是 P1 首选**——改造面最小（只动 `buildCommand` + 探测）、冷启动接近形态 1、隔离强度接近容器，且不引入 daemon 与镜像供应链。

**补充事实（不引入 bwrap 时的 systemd 等价路径）**：仓库已有 systemd 单元，当前只用了专用用户 + `NoNewPrivileges=true`（[agent-platform.service](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/systemd/agent-platform.service#L6-L16)）。把执行器做成**独立 systemd 单元**后可启用：`PrivateNetwork=yes`（断网）、`ProtectSystem=strict` + `ReadWritePaths=`（只读根）、`MemoryMax=` / `CPUQuota=`（内存/CPU）、`TasksMax=`（进程数）、`PrivateTmp=yes`。`[推断]` 这套指令在 openEuler（systemd 249+）上可用，能力接近形态 4 而**不需要任何额外二进制**。注意：**不能**把这些指令直接加到平台主单元，否则平台自己也断网。

#### 2.4.1 bwrap 具体落地骨架（`[设计，未实测]`）

目标机已具备前置条件，建议的包装形态如下（外层再套 `systemd-run` 拿 cgroup 级限制）：

```bash
systemd-run --scope --quiet \
  -p MemoryMax=512M -p CPUQuota=50% -p TasksMax=64 \
  bwrap \
    --unshare-all --die-with-parent --new-session \
    --ro-bind /usr /usr --ro-bind /lib /lib --ro-bind /lib64 /lib64 --ro-bind /bin /bin \
    --proc /proc --dev /dev \
    --tmpfs /tmp --bind "$WORKDIR" /work --chdir /work \
    --setenv PATH /usr/bin:/bin \
    -- /bin/sh -c 'ulimit -t 10; ulimit -u 64; ulimit -v 3145728; ulimit -f 10240; exec /usr/bin/python3 /work/main.py'
```

- `--unshare-all` 一次覆盖 net / user / pid / ipc / uts / cgroup 命名空间，**断网**即由此获得；`--die-with-parent` 是防孤儿的核心开关。
- `ulimit -t` = CPU 秒数（硬上限）、`-u` = 进程数、`-v` = 地址空间、`-f` = 单文件大小；**cgroup v2 的 `MemoryMax` 才约束 RSS**，`ulimit -v` 只是补充。
- 只 bind `/usr /lib /lib64 /bin` 而**不 bind `/`**，可同时规避"读到宿主 `/etc` 里配置"和 SELinux label 大面积拒绝两个问题；工作目录单独 bind 到 `/work`。`lib`/`lib64`/`bin` 在 openEuler 上多为指向 `/usr` 的符号链接，实战版见 §9.3 的 `--ro-bind-try`。
- `[推断]` SELinux enforcing 下 `--proc` / `--dev` 仍可能需要 `--dev /dev` 的默认最小设备集；若被拒绝，用 `--dev-bind /dev/null /dev/null` 之类最小化，并按 `audit2why` 结果决定是加策略还是收窄 bind。
- `[推断]` `systemd-run --scope` 需要 root 或已委派的 cgroup 权限；若平台服务以非 root 用户运行，需要给该用户 `Delegate=yes` 的 cgroup 子树，否则退化为只用 rlimit（仍然可用，只是内存约束从 RSS 降为地址空间）。

---

### 2.5 形态 5：独立 Python 执行服务（HTTP / gRPC）

| 维度 | 判断 |
|---|---|
| 隔离强度 | **取决于服务内部**：内部用形态 3/4 则等同；内部裸跑则退化回形态 1。平台侧只能约束超时/重试/并发，不能替服务做隔离 |
| 冷启动/单次开销 | 服务常驻时：`[估算]` 内网 HTTP 往返 1–20 ms + 服务内排队；服务冷启（含 Python import）另计 |
| 并发模型 | 服务自管队列/worker；平台侧按 `mechanism_runtimes.max_retries` 与 `timeout_ms` 约束；可独立水平扩缩容（这是形态 5 的核心价值） |
| 资源回收 | 服务负责；平台只负责"超时即放弃"。`[推断]` 重试可能造成重复执行，脚本必须是幂等的或服务需支持幂等键 |
| 平台改造面 | 中—大：① 注册新适配器（`type` 可自定义，`getRuntimeAdapter` 不校验枚举）；② **必须扩展输出契约**（现为 `Record<string, number>`，见 1.2）；③ `checkRuntimeHealth` 加分支；④ 调用记录补 stdout/stderr/exit_code 落点；⑤ 若 code 节点也要走它，需在 `runCodeNode` 里换成"提交到服务"的客户端，且保留 `__code_exec__` 语义 |
| openEuler 适配 | **最好（隔离与部署解耦）**：一个 systemd 单元 + 专用用户即可，不依赖 Docker；服务内部再按目标机能力选形态 4。**无离线 wheelhouse** 的影响：部署阶段需联网 `pip install -r requirements.lock` 或改用 openEuler 的 dnf 包（`python3-numpy` / `pandas` 等），并把 venv 固化进制品；运行期沙箱仍然无网 |
| 失败与僵尸 | 平台侧拿到的是网络错误/超时/5xx；僵尸进程归服务管。要防"平台以为失败、服务其实还在算"——需要服务侧任务取消接口或幂等/去重 |
| 可观测性 | 平台能拿到 `httpStatus / latencyMs / attempts / rawResponse`（[types.ts L127-L136](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/types.ts#L127-L136)）；stdout/stderr/exitCode 需由服务在响应体里回传并落库 |
| 运维复杂度 | 中高：多一个部署单元、健康检查、鉴权（`auth_ref` → bearer/apikey，[rest.ts L154-L160](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/rest.ts#L154-L160)）、版本升级与回滚 |
| 工作量 | `[估算]` 8–15 人日（服务端 + 适配器 + 输出契约扩展 + 可观测 + 前端登记页） |

**适用结论**：它是**最终主路径（P2 落位）**，但不作为第一步——目标机已具备 bwrap，先直接在 `code-exec.ts` 内做形态 4（P1）收益更快、改造更小，随后把同一套 bwrap 调用原样搬进独立服务。服务化的触发条件是"需要独立扩缩容 / 多租户 / 执行与平台解耦"，并同步扩展输出契约与调用记录字段。

---

### 2.6 形态 6：服务端跑 WASM（Pyodide / CPython-wasm）

| 维度 | 判断 |
|---|---|
| 隔离强度 | 断网 ✅（WASM 无系统调用，网络只能由宿主显式注入）、内存 ✅（线性内存上限，OOM 直接 abort）、文件系统 ✅（虚拟 FS，无宿主路径）、进程数 n/a；**CPU ❌**（无配额，只能靠超时 + `worker.terminate()`） |
| 冷启动/单次开销 | `[估算]` wasm 编译 + 实例化 300 ms–2 s；stdlib 与库加载另计；每次调用重新实例化则完全不可接受，必须复用实例 → 又回到形态 2 的状态泄漏问题 |
| 并发模型 | 单线程执行，CPU 密集会**阻塞**所在线程；必须放 `worker_threads` 或独立进程池 |
| 资源回收 | 线程/实例级回收；`worker.terminate()` 可强杀（这是相对原生 Python 的唯一"可中断"优势） |
| 平台改造面 | 大：全新执行器；`standalone` 产物只拷 `static/public/proto`（[postbuild-standalone.mjs](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/scripts/postbuild-standalone.mjs)），wasm 与 wheel 需要新增拷贝步骤；`[核实]` 现有构建链已因 edge bundle 对 Node 内置模块敏感（`code-exec.ts` 顶部注释即为此而写，[L27-L32](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/code-exec.ts#L27-L32)） |
| openEuler 适配 | 好：只要 Node 能跑；不需要 Python、不需要 Docker。**但"无法离线 wheelhouse"直接抬高了它的成本**：Pyodide 核心与库 wheel 仍需要在构建期联网获取并随制品分发（这本身就是一份 JS 侧"离线包"），否则运行时无法自举 |
| 失败与僵尸 | 无进程僵尸问题；但内存 OOM 是硬 abort，错误信息可读性差；死循环只能 terminate 线程 |
| 可观测性 | 中：stdout/stderr 可重定向捕获；无真实退出码；堆栈来自 Python 层 |
| 运维复杂度 | 低（无宿主依赖）但资产治理中等（版本、体积、完整性校验） |
| 工作量 | `[估算]` 10–20 人日；且第三方 C 扩展（scipy/部分 pandas 路径）覆盖不全 |

**适用结论**：**只能作为"没有 Python 宿主时的兜底"或"轻量规则脚本"选项**，不适合作为数据分析主路径。体积与性能代价与收益不匹配。

---

### 2.7 形态 7：长驻 Jupyter kernel 池（Enterprise Gateway 形态）

| 维度 | 判断 |
|---|---|
| 隔离强度 | **取决于 kernel 启动方式**：本地进程 = 弱（同用户、同文件系统）；EG + 容器/K8s = 强。注意 kernel 的语义是"有状态会话"，不是"一次性执行" |
| 冷启动/单次开销 | `[估算]` kernel 启动 1–3 s；热执行 10–100 ms；重量级 import 可长期摊销 |
| 并发模型 | kernel 是单线程消息队列，一 kernel 同时只处理一个 execute；需要"请求 → kernel 映射 + 会话亲和"；池化才能并发 |
| 资源回收 | kernel 空闲 culling、心跳检测、异常重启；`[推断]` 状态泄漏是设计目标而非缺陷，但与"每次脚本互不影响"的产品语义冲突 |
| 平台改造面 | 最大：kernel 协议（ZMQ/WebSocket）、消息帧、`execute_result`/`display_data` 多 MIME 输出、`execution_count`；现有 `RuntimeCallResult` 数值型输出完全不匹配；code 节点语义要从"一次性脚本"改成"会话内执行" |
| openEuler 适配 | 中：Jupyter + Python 可装；EG 可以本地进程模式（无 Docker）或 K8s 模式；但组件多、依赖重 |
| 失败与僵尸 | 心跳 + 重启 + 定期 cull；孤儿 kernel 是常见故障；`[推断]` 需要独立于平台的清理任务 |
| 可观测性 | **最强**：stdout/stderr/traceback/富输出/执行计数都能拿到；但延迟包含排队时间，需分拆 |
| 运维复杂度 | 最高：kernel 镜像/环境、网关、多租户隔离、ZMQ 端口、安全策略 |
| 工作量 | `[估算]` 20+ 人日（不含产品侧交互设计） |

**适用结论**：只有当产品明确要做"交互式数据分析 / 长会话 / 变量复用"时才立项。单纯"跑一段脚本出结果"，形态 7 是过度设计。

---

## 3. 横向总表

| 维度 | 1 一次性进程（现状） | 2 常驻 worker 池 | 3 oneshot 容器 | 4 nsjail/bwrap/systemd | 5 独立执行服务 | 6 服务端 WASM | 7 Jupyter kernel 池 |
|---|---|---|---|---|---|---|---|
| 断网 | 🟡 Win ❌ / 目标 Linux ✅ | 🟡 同 1 | ✅ `--network none` | ✅ 命名空间 | 取决于内部 | ✅ 天然 | 取决于启动方式 |
| 限内存 | 🟡 Linux `ulimit -v`；Win ❌ | 🟡 同 1 | ✅ `--memory` | ✅ cgroup/rlimit | 取决于内部 | ✅ wasm 上限 | 取决于启动方式 |
| 限 CPU | ❌（可补 `ulimit -t`） | ❌ | ✅ `--cpus` | ✅ `RLIMIT_CPU`/`cpu.max` | 取决于内部 | ❌（仅超时） | 取决于启动方式 |
| 限文件系统写 | 🟡 私有 cwd，无只读根 | 🟡 同 1 | ✅ `--read-only`+tmpfs | ✅ 只读 bind+tmpfs | 取决于内部 | ✅ 虚拟 FS | 🟡 通常有可写 workspace |
| 限进程数 | ❌（可补 `ulimit -u`） | 🟡 池大小天然有界 | ✅ `--pids-limit` | ✅ `RLIMIT_NPROC`/`TasksMax` | 取决于内部 | n/a | 取决于启动方式 |
| 冷启动量级 `[估算]` | 20–60 ms（+库 import） | 首次 50–150 ms，之后 1–5 ms | 300–800 ms | 10–60 ms | 1–20 ms（服务热） | 300 ms–2 s | 1–3 s（热执行 10–100 ms） |
| 并发模型 | 一请求一进程，无闸门 | N worker + 队列 | 一请求一容器 + 信号量 | 一请求一沙箱进程 | 服务自管队列 | 线程池，CPU 串行 | kernel 池 + 会话亲和 |
| 资源回收 | 进程退出 + 临时目录清理 | 空闲回收 + 轮换重启 | `--rm` + 悬挂清扫 | 命名空间随进程销毁 | 服务负责 | 线程 terminate | 心跳 + cull |
| 复用 runtime 契约 | 否（独立模块） | 否 | 可复用调用逻辑，需补类型 | 否（改 code-exec 内部） | **部分复用**（观测/重试/健康检查） | 否 | 否 |
| 复用 `mechanism_model_invocations` | 否（走 code 节点记录） | 否 | 需补 stdout/stderr/exit_code | 否 | 可复用现有字段 | 需补字段 | 可复用但需扩展 |
| 非数值输出（对象/JSON） | 原生支持（节点输出） | 支持 | 支持 | 支持 | **需改契约**（现只允许 number） | 支持 | 支持 |
| openEuler 适配 | ✅ | ✅ | ✅（可装；需 daemon + 构建期联网） | ✅（bwrap 已确认可装；SELinux 待实测） | ✅ | ✅（需联网取 wheel 后随制品分发） | 🟡 本地进程模式 |
| 僵尸/孤儿处理 | 有 `killTree`，残留风险 | 需 supervisor | 需清扫任务 | 较好 | 服务负责 | 无 | 需 cull |
| 可观测性 | 强（stdout/stderr/退出码） | 中（需帧化） | 强 | 强（同 1） | 中（需服务回传） | 中 | **最强** |
| 运维复杂度 | 低—中 | 中 | 高 | 中低 | 中高 | 中（资产治理） | 最高 |
| 工作量 `[估算]` | 已完成；加固 2–3 | 5–10（独立 supervisor）；3–5（服务内池化） | 3–5（backend）+ 2–3（镜像流水线） | 3–5 | 4–6（仅 code 节点路径）；8–15（含 runtime 适配器 + 前端登记） | 10–20 | 20+ |
| 本机（Win 无容器）可验证 | ✅ 已验证 | ✅ 可验证 | ❌ 不可验证 | ❌ 不可验证 | 🟡 部分（可跑 HTTP 服务，隔离不可验） | 🟡 部分（可跑 Pyodide，性能不代表目标机） | 🟡 部分（可起单 kernel，集群不可验） |

---

## 4. 推荐结论

**分五档（按目标机能力已确认的前提重新排序）：**

1. **默认基线：形态 1 + rlimit 补齐。** `unshare -n` 已确认可用，断网不再是"可能做不到"；再补 `ulimit -t`（CPU 秒数）与 `ulimit -u`（进程数）后，形态 1 在目标机可达到「断网 ✅ / 内存 🟡 / CPU ✅ / 进程数 ✅ / 只读根 ❌」。配套加并发信号量与启动期孤儿清扫。
2. **强隔离引擎：形态 4（bubblewrap）。** P1 先直接进 `code-exec.ts` 的 `buildCommand`（§2.4.1 骨架），最快拿到真隔离；**最终原样搬进独立执行服务**。能力探测增加 `bwrapOk`，不满足时**显式回退形态 1**并在 `capabilities` 中标明。
3. **最终主路径：形态 5（独立执行服务）+ 形态 4（bwrap），取舍见 §12。** 执行器独立 systemd 单元、专用用户、不持有平台密钥（`DATABASE_URL` / `AUTH_SECRET`）；平台侧按 §10 接入。
4. **备选：形态 3（Docker）。** 只在不可信多租户或必须镜像化依赖时启用；不作为默认 backend（冷启动 + 无 wheelhouse 下的镜像流水线成本，见 §8.2）。
5. **不建议作为主路径**：形态 2 不要放在 Next 进程内；形态 6 仅作兜底；形态 7 仅在交互式分析需求成立时立项。

**四条必须写进产品/运维说明的硬事实（不要美化）：**

- 当前 `code-exec.ts` 的静态检查**不是安全边界**，Python 反射可绕过；真正的边界只能是进程 + OS/命名空间/容器。
- **目标机已确认 `unshare -n` 可用，但 Windows 开发机仍做不到断网与内存上限**（代码里如实返回 false）。"已隔离"的结论只能在 openEuler 上得出，不能在开发机得出。
- **无法离线 wheelhouse** 是部署约束：运行期沙箱无网，但依赖安装必须在部署/镜像构建阶段联网完成并固化（venv 或 dnf 系统包），否则执行服务起不来。
- 形态 5 接入 `invokeModel` 时，**输出契约是硬阻塞**：`RuntimeCallResult.outputs` 是 `Record<string, number>`，`parseRuntimeOutputs` 会对非数值抛 `MISSING_OUTPUT`（[rest.ts L77-L109](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/runtime/rest.ts#L77-L109)）。数据分析脚本返回嵌套对象必须先扩展契约，否则只能继续走 code 节点路径。

---

## 5. 分阶段路径

### P0（现在就能做）— 形态 1 加固 + rlimit
- `buildCommand` 增加 `ulimit -t <cpu 秒>` / `ulimit -u <进程数>`（与现有 `ulimit -v` 同一层 `sh -c` 包装），把 CPU 与进程数从"无"补到"有"。
- 并发闸门：全局/按工作流限制 code 节点并发（避免一次批量打满宿主）。
- 孤儿清理：启动时清理历史 `code-exec-*` 临时目录；POSIX `detached` 子进程补父进程死亡检测。
- 能力透明：`capabilities` 在运行详情/节点输出里可见；`networkIsolation=false` 时明确说明。
- 验收：单测（正常/超时/超量/被拒/CPU 超限/进程数超限）+ `pnpm ts-check`、`pnpm test` 全绿。
- 工作量 `[估算]` 2–3 人日。

### P1（强隔离首选）— 形态 4：bubblewrap 包装
- `probeCapabilities` 增加 `bwrapOk`（`bwrap --unshare-all --die-with-parent true` 探测），与 `unshare` / `ulimit` 探测并列。
- `buildCommand` 增加 bwrap 分支（§2.4.1 骨架：`--unshare-all`、`--die-with-parent`、最小 ro-bind、`--tmpfs /tmp`、工作目录 bind）。
- 回退策略：bwrap 不可用或被 SELinux 拒绝时**显式回退形态 1**，并在 `capabilities` 里写明"未启用 bwrap 及原因"，不静默。
- 目标机验收：脚本内建连失败（断网）、`ulimit` 触发被杀的错误可辨识、只读根写入失败、进程数超限失败；用 `ausearch` / `audit2why` 检查 SELinux 拒绝。
- 工作量 `[估算]` 3–5 人日 + 目标机策略调优。

### P2（主路径落位）— 形态 5：独立执行服务 + 形态 4 bwrap
- 新部署单元：按 §9 的 systemd 单元 + 专用用户 + bwrap backend；执行器不持有平台密钥。
- 平台侧：按 §10.2 接入客户端 + 并发信号量；`__code_exec__` 增加 `backend` / `sandbox` 字段，零 DDL。
- 依赖安装：dnf 系统包或部署期 venv（无 wheelhouse，禁止运行期 pip）。
- 验收：服务不可用时显式失败；429/503 映射为 `EXECUTOR_UNAVAILABLE`；断网/内存/CPU/进程数/只读根五项见 §9.5。
- 工作量 `[估算]` 4–6 人日 + 目标机验证。
- **条件分支**：若同期要让机理模型版本也跑 Python，则一并做 §10.3 的 runtime 契约扩展（`structured` + 适配器 `health`）与 invocations 补列，额外 3–5 人日；只做 code 节点时**不触发**。

### P3（有条件备选）— 形态 3：Docker backend
- 前提：确认 daemon 权限、镜像构建期联网或可导入镜像（无 wheelhouse）。
- 做法：同一执行器接口下增加 docker backend（§9.4 参数），平台侧零改动。
- 验收：悬挂容器清扫、OOM（137）退出码可辨识、镜像版本锁定、SELinux 标签正确。
- 工作量 `[估算]` 3–5 人日（backend 分支）；镜像构建/导入流水线另计 2–3 人日。

### P4（性能优化，按需）— 形态 2 池化（并入服务内部）
- 在形态 5 服务内做 worker 池 + 请求 ID + 超时杀 worker；平台侧不变。
- 工作量 `[估算]` 3–5 人日（在 P2 执行服务内部做，不新增部署单元）。

### P5（按产品需求）— 形态 6 / 形态 7
- 形态 6：仅在"目标机无 Python 且必须有脚本能力"时启动。
- 形态 7：仅在"交互式分析 / 会话状态复用"成为明确需求时启动。

---

## 6. 当前环境可验证 / 只能设计不能验证

### 6.1 现在就能验证（Windows 开发机）

| 项 | 可验证内容 | 备注 |
|---|---|---|
| 形态 1 | 全链路（已完成）：正常/超时/被拒/保存期校验/可观测字段 | `[实测]` 已在 3000 standalone 冒烟 |
| 形态 2 | 可在 Windows 上用 Node supervisor + Python 子进程做原型，验证协议、超时杀 worker、回收 | 无法验证 Linux 侧的进程组/孤儿行为 |
| 形态 4 的"包装逻辑" | 可以写探测 + `buildCommand` 分支 + 单测（探测在 Windows 恒为 false） | **隔离效果不可验证**：Windows 无 namespace |
| 形态 5 的平台侧 | 可以在本机起一个 HTTP 执行服务，验证适配器注册、超时/重试、观测字段落库、对象输出契约改造 | **服务内部隔离强度不可验证** |
| 形态 6 | 可以在 Node 里加载 Pyodide 做冒烟，验证 stdout 捕获、内存上限、worker terminate | 性能/体积判断不代表目标机 |
| 形态 7 | 可以在 Windows 上启动单个 Jupyter kernel 验证协议 | 池化/多租户/culling 不可验证 |

### 6.2 目标机已具备条件、但仍需在 openEuler 上实测（本机不可验证）

> 下表"已确认的前置"均为 `[已确认：用户提供]`，本机未复现；"仍需实测"才是真正的验收项。

| 项 | 已确认的前置 | 仍需要实测的内容 |
|---|---|---|
| 形态 1 的断网 | `unshare -n true` 成功 | `getSandboxCapabilities()` 返回 `networkIsolation=true`；真实脚本建连确认失败 |
| 形态 1 的 CPU / 进程数 | 可加 `ulimit -t` / `-u` | 死循环是否在 CPU 秒数上限被杀；fork 炸弹是否被 `ulimit -u` 拦住 |
| 形态 3 容器 | docker 可安装 | daemon 权限、镜像构建期联网、cgroup v2 下 `--memory` / `--cpus` 生效、悬挂容器清扫 |
| 形态 4 bwrap | bubblewrap 可安装 + user ns 可用 + cgroup v2 | `bwrap --unshare-all` 在 **SELinux enforcing** 下是否被拒；最小 bind 集合是否够用；`systemd-run --scope` 的 cgroup 委派 |
| 形态 5 隔离强度 | 同上 | 服务内部 bwrap / 容器策略是否真正生效；取消与幂等行为 |
| 形态 6 资产 | Node 可跑 | Pyodide 核心与 wheel 的联网获取、制品分发体积与加载时间 |
| 形态 7 网关 | Python 可装 | 是否允许本地进程模式 / K8s；kernel culling 与多租户隔离 |

---

## 7. 目标机验收清单（能力已确认，剩下的是"实测生效"与"部署前置"）

已确认（`[已确认：用户提供]`）：`python3`、`pip`、`docker`、`bubblewrap` 可安装；cgroup 可升级 v2；SELinux 可为 enforcing；`unshare -n true` 成功；**无法提供离线 wheelhouse**。

仍需在目标机完成的验收项：

1. `getSandboxCapabilities()` 返回 `networkIsolation=true`；真实脚本建连失败。
2. bwrap + SELinux enforcing 冒烟：`bwrap --unshare-all --die-with-parent --ro-bind /usr /usr --proc /proc --dev /dev true` 是否成功；失败时用 `audit2why` 定位。
3. cgroup v2 限额：`systemd-run --scope -p MemoryMax=512M -p CPUQuota=50% -p TasksMax=64` 是否生效；非 root 运行是否需要 cgroup 委派。
4. `ulimit -t` / `-u` / `-v` 在目标机对 Python 的实际效果（尤其 numpy 多线程下 `-v` 是否误杀）。
5. Docker：daemon 权限、构建期联网可否、`--memory` OOM 退出码、悬挂容器清理。
6. 依赖安装路径：联网 `pip install` 还是 dnf 系统包；venv 固化方式；升级/回滚步骤。
7. 平台访问执行端口的网络策略与 `auth_ref` 注入方式（仅形态 5 需要）。

以上第 1–4 项完成前，形态 1 与形态 4 的"隔离已达标"只能算设计目标。

---

## 8. 形态排序修正与「无离线 wheelhouse」的否决项

### 8.1 最终排序（替代 §0 的初版结论）

| 档位 | 形态 | 决策 | 一句话理由 |
|---|---|---|---|
| **主路径** | 形态 5 独立执行服务 + 形态 4 bubblewrap | **采纳** | 冷启动最低、无 daemon/镜像、可独立扩容；执行器不持有平台密钥 |
| 过渡实现 | 形态 4 直接进 `code-exec.ts` | 采纳（P1） | 最快拿到真隔离，后续原样搬进服务 |
| 备选 | 形态 3 oneshot 容器 | 有条件采纳（P3） | 只在不可信多租户 / 必须镜像化依赖时启用 |
| 兜底 | 形态 1 + rlimit | 保留 | bwrap 不可用或 SELinux 拒绝时显式回退 |
| 降级 | 形态 2 worker 池 | 仅服务内部使用 | 放 Next 进程内不可运维 |
| 不推荐 | 形态 6 WASM | 仅"无 Python 宿主"兜底 | wheel 资产同样受"无离线 wheelhouse"约束 |
| 不推荐 | 形态 7 Jupyter | 仅交互式分析需求 | 与"一次性脚本"语义冲突 |

### 8.2 「无离线 wheelhouse」具体否掉了什么

| 设计假设 | 结论 | 依据 | 替代做法 |
|---|---|---|---|
| 沙箱内 `pip install` 第三方包 | ❌ 否掉 | 运行期 `--unshare-all` 断网，且无本地 wheel | 依赖必须预装；禁止运行期 pip |
| 运行期按需装新库 | ❌ 否掉 | 同上 | 每次新增依赖都走"重新部署执行器"流程 |
| Pyodide 首次从 CDN 拉 wheel | 🟡 取决于平台主机是否有外网，不可作为生产依赖 | 现场出网策略未确认；即便能出网，运行期依赖 CDN 也不可接受 | 构建期把 wheel 打进制品 |
| Pyodide wheel 随制品分发 | 🟡 可行但重 | 构建机需联网获取，产物体积大（核心 + numpy/pandas 数十 MB） | 只在"无 Python 宿主"时采用 |
| Docker 镜像构建期 `pip install` | 🟡 仅构建机可行 | 目标机能否出网未确认；无 wheelhouse 时只能靠构建机联网或 dnf 源 | 在联网构建机构建镜像 → `docker save/load` 或内网 registry |
| Docker 离线分发镜像 | 🟡 可行但重 | 镜像 tar 不是 wheelhouse，技术上可导入 | `[推断]` 需确认允许导入镜像；每次依赖变更都要重传 |
| 无 wheel 的版本可复现 | 🟡 弱化 | 没有 wheel 哈希，`requirements.lock` 只能锁版本 | 记录 `pip freeze`/`dnf list installed` 到镜像与健康检查 |
| numpy / pandas | ✅ 可行 | openEuler 有 `python3-numpy` / `python3-pandas` 等 dnf 包；或部署期联网装 venv | 见 §8.3 |

**一句话：无 wheelhouse 不等于不能跑 Python，但它把"运行期装依赖"彻底否掉，并把"依赖分发"从 `pip install` 变成"部署期联网安装"或"dnf 内网源安装"，这也是容器路径成本上升的主要原因。**

### 8.3 对数据分析脚本（numpy/pandas）的影响与应对

**影响（`[估算]`，需目标机实测）**

- `import numpy` 约 100–300 ms，`import pandas` 约 300–800 ms；每次调用都重新装一遍会让单节点耗时翻倍，工作流多 code 节点时体验明显变差。
- 大 DataFrame 通过 stdin/stdout 传递会撞上现有 1 MiB stdout 上限，也会让序列化开销超过计算本身。
- 依赖版本漂移会让"同一脚本昨天能跑今天报错"，且无 wheelhouse 时无法用哈希锁定二进制。

**应对（按优先级）**

1. **依赖来源固定**：优先 openEuler dnf 包（`python3-numpy`、`python3-pandas`、`python3-scipy`，走内网镜像源）；其次部署期建 venv 联网 `pip install -r requirements.lock`，并把 venv 固化到 `/opt/agent-pyexec/venv`。**两种方式都不允许运行期安装。**
2. **import 摊销**：执行器启动时预热 `numpy`/`pandas`，随后用 **preload-then-fork（zygote）** 模式派生子进程，子进程继承已加载模块的内存，单次启动可降到 `[估算]` 5–20 ms。`[推断]` 必须同时设置 `OPENBLAS_NUM_THREADS=1`、`OMP_NUM_THREADS=1`、`MKL_NUM_THREADS=1`，否则 fork 后线程池状态可能异常，需实测。
3. **不要把池做成"状态复用"**：zygote 只复用"只读库加载"，请求之间仍一进程一隔离；变量、文件、内核状态不跨请求。
4. **大对象走文件**：输入写 `/work/input.json`，输出写 `/work/output.json`，平台读取后落库；不要让 DataFrame 走 stdout。`[设计]` 需要把 `__code_exec__` 的 stdout 上限与文件回传分开配置。
5. **版本可观测**：执行器 `/healthz` 返回 Python/numpy/pandas 版本，平台在 `__code_exec__` 里记录 `sandbox.deps`，便于排查"环境漂移"。
6. **超时匹配任务**：`CODE_EXEC_TIMEOUT_MS` 现有上限 60000，数据分析脚本需要按任务类型分级（例如默认 10s、分析类 60s），不要全局放开。

---

## 9. 主路径落地配置（可直接照抄）

> 以下 unit 与命令是**设计稿 `[设计，未实测]`**：参数含义准确，但 SELinux 策略、cgroup 委派、openEuler 上 `/lib64` 等路径形态需按 §9.6 / §11 的验收步骤确认后再定稿。

### 9.1 专用用户与目录

```bash
useradd --system --shell /usr/sbin/nologin \
  --home-dir /var/lib/agent-pyexec --create-home pyexec
install -d -m 0750 -o pyexec -g pyexec \
  /var/lib/agent-pyexec/work /etc/agent-pyexec
```

`/etc/agent-pyexec/pyexec.env`（**只放执行器自己的变量，严禁放 `DATABASE_URL` / `AUTH_SECRET` / LLM 密钥**）：

```ini
PYEXEC_LISTEN=127.0.0.1:8770
PYEXEC_MAX_WORKERS=4
PYEXEC_TIMEOUT_MS=10000
PYEXEC_MEMORY_MB=512
PYEXEC_CPU_SEC=10
PYEXEC_PIDS=64
PYEXEC_MAX_OUTPUT_BYTES=1048576
PYEXEC_BWRAP=/usr/bin/bwrap
PYEXEC_PYTHON=/opt/agent-pyexec/venv/bin/python
```

### 9.2 systemd 执行器单元（完整）

`/etc/systemd/system/agent-pyexec.service`：

```ini
[Unit]
Description=Agent Platform Python Executor (bubblewrap)
After=network.target
# 平台通过 127.0.0.1:8770 调用；不反向依赖平台

[Service]
Type=simple
User=pyexec
Group=pyexec
WorkingDirectory=/var/lib/agent-pyexec
EnvironmentFile=/etc/agent-pyexec/pyexec.env
ExecStart=/opt/agent-pyexec/venv/bin/python -m pyexec.server
Restart=on-failure
RestartSec=2s
KillMode=control-group
TimeoutStopSec=15

# --- 权限收紧 ---
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
UMask=0077
LimitNOFILE=4096
LimitNPROC=512

# --- 文件系统 ---
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
PrivateDevices=yes
ReadWritePaths=/var/lib/agent-pyexec/work
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RemoveIPC=yes

# --- 网络：只监听回环，禁止出网 ---
# 用 IPAddressDeny/Allow 而不是 PrivateNetwork：PrivateNetwork=yes 会把服务放进
# 独立 netns，宿主上的平台就无法再通过 127.0.0.1:8770 访问它（除非改用 Unix socket）。
# 本方案用"默认拒绝一切 + 只放行 loopback"达到同样效果，且不破坏回环调用。
IPAddressDeny=any
IPAddressAllow=localhost
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
# 更强方案（可选）：PrivateNetwork=yes + Unix socket，平台侧需支持 socketPath 调用后再启用

# --- cgroup v2 资源上限（服务级；单请求另用 rlimit）---
MemoryHigh=1536M
MemoryMax=2G
MemorySwapMax=0
CPUQuota=200%
CPUWeight=100
TasksMax=512

# --- SELinux ---
# 默认沿用系统策略；只有在最小策略无法放行时才临时改用下一行，并在报告中标注风险
# SELinuxContext=system_u:system_r:unconfined_service_t:s0

# --- 可选：收紧系统调用（首次上线不建议开，稳定后再加）---
# SystemCallFilter=@system-service @mount
# SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
```

**依赖 cgroup v2 的指令（必须标注）**：`MemoryHigh`、`MemoryMax`、`MemorySwapMax`、`CPUQuota`、`CPUWeight`、`TasksMax`。cgroup v1 下这些要么语义不同、要么需要额外 controller 挂载；目标机已确认可升级到 v2，因此按 v2 写。`LimitNPROC` 是 rlimit（不依赖 cgroup），与 `TasksMax` 双重兜底。

`KillMode=control-group` 是防孤儿的关键：服务停止时把 cgroup 内所有 bwrap 子进程一起杀掉，不依赖 bwrap 自身退出。

> **容量口径要先对齐，否则 MemoryMax 会误杀整个服务**：`MemoryMax=2G` 是**服务总闸**，若 `PYEXEC_MAX_WORKERS=4` 且单请求按 512 MB 估算，4×512 MB 就已经打满，再叠加 Python/服务自身开销必然触发服务级 OOM。上线前必须让 `MemoryMax ≈ PYEXEC_MAX_WORKERS × 单请求上限 + 1 GiB 服务开销`，或把单请求放进各自的 `systemd-run --scope` 子 cgroup（需要给执行器 `Delegate=yes` 的 cgroup 子树）。

### 9.3 bubblewrap 完整参数行

```bash
bwrap \
  --unshare-all \
  --die-with-parent \
  --new-session \
  --clearenv \
  --setenv PATH /usr/local/bin:/usr/bin:/bin \
  --setenv HOME /work \
  --setenv TMPDIR /tmp \
  --setenv PYTHON /opt/agent-pyexec/venv/bin/python \
  --setenv PYTHONIOENCODING utf-8 \
  --setenv PYTHONUTF8 1 \
  --setenv PYTHONDONTWRITEBYTECODE 1 \
  --setenv PYTHONNOUSERSITE 1 \
  --ro-bind /usr /usr \
  --ro-bind-try /lib /lib \
  --ro-bind-try /lib64 /lib64 \
  --ro-bind-try /bin /bin \
  --ro-bind /opt/agent-pyexec/venv /opt/agent-pyexec/venv \
  --ro-bind-try /etc/localtime /etc/localtime \
  --proc /proc \
  --dev /dev \
  --tmpfs /tmp \
  --bind "$WORKDIR" /work \
  --chdir /work \
  --hostname sandbox \
  -- /bin/sh -c 'ulimit -t 10; ulimit -u 64; ulimit -v 3145728; ulimit -f 10240; exec "$PYTHON" /work/main.py'
```

> 两处易踩坑，已在上行修正：
> - **`--clearenv` 会清掉一切未显式 `--setenv` 的变量**，包括 `$PYTHON`。必须显式 `--setenv PYTHON …`（或用字面路径），否则 `exec "$PYTHON"` 展开为空、直接报 127。
> - **`ulimit -v` 是地址空间（RLIMIT_AS），不是 RSS**。numpy/BLAS 启动时会预留大量虚拟地址空间，`524288`（512 MB）极易在 import 阶段就失败；这里给 3 GiB 的宽松值，真正的 RSS 上限交给 cgroup `MemoryMax`。

| 参数 | 挡住什么 |
|---|---|
| `--unshare-all` | 一次断开 net / pid / user / uts / ipc / cgroup 命名空间：无网、看不到宿主进程、hostname 隔离 |
| `--die-with-parent` | 父进程（bwrap）死亡即杀掉沙箱内所有进程，防孤儿 |
| `--new-session` | 新会话，阻断 TTY 注入类攻击（如 TIOCSTI） |
| `--clearenv` + 显式 `--setenv` | 不继承宿主环境变量，与平台侧 env 白名单互为补充；**必须把 `PYTHON` 也显式设上**，否则 `exec "$PYTHON"` 为空 |
| `--ro-bind /usr /usr` | 只读运行时根；**不 bind `/`**，避免读到宿主 `/etc` 里的配置与 SELinux 大面积 label 拒绝 |
| `--ro-bind-try /lib /lib64 /bin` | 现代发行版上这三者常是指向 `/usr` 的符号链接，用 `-try` 避免 bind 失败；同一目标上也可直接省略 |
| `--ro-bind venv` | 依赖只读，脚本无法篡改 numpy/pandas |
| `--ro-bind-try /etc/localtime` | 仅给时区信息，避免 pandas 时区操作异常；缺失时自动跳过 |
| `--proc /proc` | 给 pid 命名空间内的 procfs，避免泄露宿主进程列表 |
| `--dev /dev` | 最小设备集，不暴露宿主设备（`[待实测]` 与 systemd `PrivateDevices=yes` 叠加时的表现） |
| `--tmpfs /tmp` | 临时写盘不落宿主，容量受 cgroup 内存约束 |
| `--bind "$WORKDIR" /work` | **唯一可写路径**，按请求隔离 |
| `--chdir /work` | 相对路径都落在工作区 |
| `--hostname sandbox` | 不泄露宿主 hostname |
| `ulimit -t` | CPU 秒数硬上限（RLIMIT_CPU） |
| `ulimit -u` | 进程数上限（RLIMIT_NPROC），挡 fork 炸弹；`[待实测]` RLIMIT_NPROC 按**真实 UID 全局计数**，多沙箱并发会共享同一配额，64 可能偏小 |
| `ulimit -v` | 地址空间上限（RLIMIT_AS），只作补充；给 3 GiB 是为了不误杀 numpy，**RSS 级约束靠 cgroup `MemoryMax`** |
| `ulimit -f` | 单文件大小上限（RLIMIT_FSIZE），挡写爆磁盘 |
| 未加 `--cap-add` | 沙箱内默认无 capability |
| 未加 `--share-net` | 保持断网；一旦有人加这个参数，断网即失效，需在代码里禁止 |

> `[推断]` SELinux enforcing 下 `--proc` / `--dev` 可能出现 `mount` 相关 AVC，处理见 §9.6。
>
> **用户态权限差异**：`unshare -n true` 若是在 root 下验证的，并不等于 `pyexec` 用户也能创建 user namespace。§11 验收必须**以 `pyexec` 身份**复跑一次 `unshare -n true` 与 `bwrap --unshare-all true`，否则 systemd 单元里的 `User=pyexec` 会直接失败。
>
> 若使用 dnf 系统 Python 而非 venv，把 `PYTHON=/usr/bin/python3` 并去掉 venv 的 bind（`/usr` 已覆盖 site-packages 在 `/usr/lib64/python3.x` 的情况，因为 `/usr` 整体只读绑定）。

### 9.4 Docker backend 的参数与 SELinux 标签

仅作为备选 backend；参数与 bwrap 一一对应：

```bash
docker run --rm --init \
  --name "pyexec-$REQ_ID" \
  --label pyexec=1 \
  --network none \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  --memory 512m --memory-swap 512m \
  --cpus 1.0 --cpu-shares 512 \
  --pids-limit 64 \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --security-opt label=type:container_t \
  --user "$(id -u pyexec):$(id -g pyexec)" \
  --ulimit cpu=10:10 --ulimit nofile=256:256 \
  --cgroupns private \
  -v "$WORKDIR:/work:rw,Z" \
  -w /work \
  -e HOME=/work -e TMPDIR=/tmp \
  -e PYTHONIOENCODING=utf-8 -e PYTHONUTF8=1 \
  -e PYTHONDONTWRITEBYTECODE=1 -e PYTHONNOUSERSITE=1 \
  agent-pyexec:1.2.0 \
  /opt/agent-pyexec/venv/bin/python /work/main.py
```

> 与 bwrap 版的两处差异要在部署时确认：
> - `--user "$(id -u pyexec):$(id -g pyexec)"` 必须与宿主 `$WORKDIR` 的属主一致，否则 `-v` 挂载进来后脚本无法写 `/work`（镜像内无需再建同名用户，直接用数字 uid 即可）。
> - **不要加 `--memory-swappiness`**：该参数只在 cgroup v1 有效，目标机是 cgroup v2，会被忽略甚至报错；禁用 swap 只需 `--memory-swap` 与 `--memory` 相等。

| 参数 | 挡住什么 / 说明 |
|---|---|
| `--network none` | 断网（等价 bwrap `--unshare-all` 的 net 部分） |
| `--read-only` | 只读根；只能写 `--tmpfs` 与 `/work` |
| `--tmpfs /tmp:...` | 临时目录不落宿主，`noexec/nosuid` |
| `--memory` / `--memory-swap` | 内存硬上限；两者相等即禁用 swap（cgroup v2 下不要用 `--memory-swappiness`） |
| `--cpus` | CPU 配额（cgroup v2 `cpu.max`） |
| `--pids-limit` | 进程数上限（cgroup `pids.max`） |
| `--cap-drop ALL` + `no-new-privileges` | 无 capability、不可提权 |
| `--user "$(id -u pyexec):$(id -g pyexec)"` | 与宿主工作目录属主一致的非 root uid；否则 `/work` 不可写 |
| `--ulimit cpu=10:10` | 额外一层 CPU 秒数硬上限 |
| `--init` | 容器内 PID 1 负责回收僵尸 |
| `--cgroupns private` | cgroup v2 下每容器独立 cgroup 视图 |
| `-v ...:rw,Z` | **SELinux 私有两标签**：`Z` 把 `/work` 重标为容器可访问的 `container_file_t`；共享同一目录给多容器时用 `z` |
| `label=type:container_t` | 显式容器域；若需 MCS 多租户隔离，再加 `label=level:s0:c<cat>`（`[推断]` 需与宿主策略匹配） |

**SELinux 处理要点**

- 不要为了跑通容器执行 `setenforce 0`。
- `:Z` 会修改宿主 `$WORKDIR` 的标签，因此工作目录必须是**每次请求新建的临时目录**（现有 `mkdtemp` 语义正好合适），不要对长期共享目录用 `:Z`。
- 若被拒：`ausearch -m avc -ts recent | audit2why`，优先用标签修复（`semanage fcontext` + `restorecon`）而不是写宽策略。
- `[推断]` 容器内若需要写 cgroup 或调整 cgroup，可能需要 `setsebool -P container_manage_cgroup on`；本方案所有限制都在宿主侧传入，不需要容器内改 cgroup，默认不必开。

### 9.5 cgroup v2 限制的验证命令（证明"真的生效"）

```bash
# 0) 确认是 cgroup v2，而不是 v1
stat -fc %T /sys/fs/cgroup          # 期望输出 cgroup2fs
systemctl --version                 # 需要 249+ 才完整支持下列指令

# 1) systemd 是否接受了 unit 里的限制（不是只看文件写没写）
systemd-analyze verify /etc/systemd/system/agent-pyexec.service
systemctl show -p MemoryMax -p MemoryHigh -p MemorySwapMax \
  -p CPUQuotaPerSecUSec -p TasksMax agent-pyexec.service

# 2) 运行时 cgroup 实际值（路径以 system.slice 为准）
CGROUP=/sys/fs/cgroup/system.slice/agent-pyexec.service
cat $CGROUP/memory.max       # 期望 2147483648
cat $CGROUP/memory.high
cat $CGROUP/memory.swap.max  # 期望 0
cat $CGROUP/cpu.max          # 期望 "200000 100000"（2 核）
cat $CGROUP/pids.max         # 期望 512

# 3) 证明 CPU 配额真的在节流（不是只写进 unit）
# CPUQuota=200% 是"总量 2 核"，单请求跑不满；必须并发起 >=3 个 busy loop 才会被节流
# （每个沙箱有 ulimit -t 10，单进程 10s 后自己被杀，所以要在 10s 窗口内观察）
cat $CGROUP/cpu.max                # "200000 100000"
for i in 1 2 3 4; do (bwrap ... -- /bin/sh -c 'while :; do :; done' &) ; done
while :; do cat $CGROUP/cpu.stat | grep -E 'nr_throttled|throttled_usec'; sleep 2; done
# cpu.stat 的 nr_throttled / throttled_usec 必须增长；不增长说明配额没生效

# 4) 证明内存上限真的触发 OOM
cat $CGROUP/memory.current
cat $CGROUP/memory.events
# 分配超过 MemoryMax 后，oom / oom_kill 计数必须增长
dmesg | tail -n 30 | grep -i oom

# 5) 证明进程数上限真的生效
cat $CGROUP/pids.current
cat $CGROUP/pids.events
# 触发超过 pids.max 后，max 计数必须增长

# 6) 证明单请求 rlimit 生效（在沙箱内看）
bwrap ... -- /bin/sh -c 'ulimit -a'
bwrap ... -- /opt/agent-pyexec/venv/bin/python -c \
  "import resource; print(resource.getrlimit(resource.RLIMIT_CPU), resource.getrlimit(resource.RLIMIT_NPROC), resource.getrlimit(resource.RLIMIT_AS))"

# 7) 证明断网与命名空间
bwrap ... -- /opt/agent-pyexec/venv/bin/python -c \
  "import socket; socket.create_connection(('1.1.1.1', 53), 2)"   # 必须抛错
bwrap ... -- /bin/sh -c 'grep NSpid /proc/self/status; cat /proc/net/route'
# NSpid 应有多层（说明在 pid namespace 内）；路由表应为空
```

> 判定标准：`systemctl show` 只证明"配置被接收"；`cpu.stat` 的 `nr_throttled`、`memory.events` 的 `oom_kill`、`pids.events` 的 `max` 增长才证明"限制在运行时真的生效"。

### 9.6 SELinux 需要放行的策略项

**诊断顺序（先诊断，再最小放行）**

```bash
getenforce
sestatus | head
ausearch -m avc -ts recent | audit2why
```

**需要放行的项（按出现概率排序）**

1. **工作目录标签**：`/var/lib/agent-pyexec/work` 若被拒绝访问，按用途设置标签：
   ```bash
   semanage fcontext -a -t var_lib_t '/var/lib/agent-pyexec/work(/.*)?'
   restorecon -Rv /var/lib/agent-pyexec/work
   ```
2. **venv 标签**：`/opt/agent-pyexec/venv` 若不可读：
   ```bash
   semanage fcontext -a -t usr_t '/opt/agent-pyexec/venv(/.*)?'
   restorecon -Rv /opt/agent-pyexec/venv
   ```
   `[推断]` 具体类型按发行版策略而定，先用 `matchpathcon` 确认默认标签，不要硬套。
3. **bwrap 的 mount / proc / dev**：SELinux 若拒绝 `mount` 或 `--proc` / `--dev`，用最小模块：
   ```bash
   ausearch -m avc -ts recent | audit2allow -M agent_pyexec_min
   cat agent_pyexec_min.te        # 先审阅，只保留必要 allow
   semodule -i agent_pyexec_min.pp
   ```
   禁止直接生成"全放行"模块；审阅时只保留 `mount`、`proc`、`dev` 相关必要规则。
4. **执行器进程域**：若 `pyexec` 用户默认域不允许创建 user namespace / mount，优先给执行器一个专用域并只放行所需能力；**确实无法最小化时**，才用 unit 里的 `SELinuxContext=...unconfined_service_t` 兜底，并把它记为残余风险。
5. **Docker 路径**：`-v ...:Z` 负责重标；若用 registry/镜像层，确认镜像自带正确标签。`[推断]` 极端情况下需要 `setsebool -P container_manage_cgroup on`，本方案默认不需要。

**不要做的事**：`setenforce 0` 长期运行、`semodule -i` 一个 `allow *` 的模块、把 `/var/lib/agent-pyexec/work` 标成 `unconfined_t`。

---

## 10. 平台侧改造点与优先级

### 10.1 三个硬阻塞的具体改法

| 硬阻塞 | 具体改法 | 优先级 | 是否必须现在做 |
|---|---|---|---|
| `runCodeNode` 不走 `invokeModel` | **保持独立链路（架构决策 P0）**：code 节点输出本来就是任意 JSON，硬塞进 `invokeModel` 只会被数值契约卡住。P0/P1 阶段 `runCodeNode` 继续调 `executeCode`（bwrap 在其内部生效）；P2 再新增 `py-exec-client.ts` 并改为调执行器；`invokeModel` 全程不动 | **P0（决策）/ P2（实现）** | 是（code 节点主路径） |
| 机理模型版本也要跑 Python | 不改 `execution_mode='python'`（DB 校验只允许 formula/runtime，见 [mechanism.ts L2061-L2076](file:///d:/资料/部署/ai_openEuler_remotedb/AgentPlatform_openEuler_RemoteDB/app/src/lib/mechanism.ts#L2061-L2076)）；注册新 runtime 类型（如 `python-exec`），版本绑定 `runtime_id`，走现有 `execution_mode='runtime'` | **P1（条件）** | 只有机理模型需要 Python 时才做 |
| `outputs: Record<string, number>` | `RuntimeCallResult` 增加可选 `structured?: unknown`；`parseRuntimeOutputs` 数值解析失败时把原始体放进 `structured`，不再直接判 `INVALID_RESPONSE`；同时把 `health` 变成 `RuntimeAdapter` 的可选方法，消除 `checkRuntimeHealth` 的硬编码分支 | **P1** | 与上一行同条件 |
| invocations 缺 stdout/stderr/exit_code | 幂等 DDL：`ADD COLUMN IF NOT EXISTS stdout text, stderr text, exit_code integer, sandbox jsonb`；写入前截断（建议 8 KB）与脱敏（去掉疑似密钥/连接串） | **P1** | 与上一行同条件；**code 节点路径零 DDL**（继续用 `__code_exec__`） |

**结论**：如果本期只做"工作流 code 节点跑 Python"，**P0 不需要动 runtime 契约、不需要动 `invokeModel`、不需要 DDL**；三个硬阻塞里只有第一个需要处理（而且是"保持独立"而不是"强行统一"）。

### 10.2 执行器客户端契约（建议，`[设计]`）

```ts
// app/src/lib/py-exec-client.ts（新增）
export interface PyExecResult {
  ok: boolean;
  output?: unknown;          // 任意 JSON 对象，成为 code 节点输出
  stdout: string;            // 已截断
  stderr: string;            // 已截断
  duration_ms: number;
  exit_code: number | null;
  signal?: string | null;
  backend: 'bwrap' | 'docker' | 'subprocess';
  sandbox: {
    network: boolean;        // 是否真的断网
    memory_mb: number;
    cpu_sec: number;
    pids: number;
    readonly_root: boolean;
  };
  error?: { code: string; message: string; rule?: string };
}
```

`runCodeNode` 只需把 `executeCode(...)` 换成 `callPyExec(...)`，并把 `codeExecMeta(result)` 映射成同名字段；`__code_exec__` 继续塞进 `workflow_node_runs` 输出，**不新增表**。同时补：
- 全局并发信号量（默认例如 4，防止一次批量打满执行器）；
- 执行器返回 429/503 时显式失败（错误码如 `EXECUTOR_UNAVAILABLE`），**不回退成桩结果**；
- 启动时若执行器不可达，健康检查里标红，而不是等到第一次运行才暴露。

### 10.3 runtime 契约扩展（仅 P1 条件触发）

```ts
// app/src/lib/runtime/types.ts
export interface RuntimeCallResult {
  ok: true;
  outputs: Record<string, number>;
  structured?: unknown;   // 新增：非数值结果（对象/数组）
  // 其余字段保持不变
}

export interface RuntimeAdapter {
  type: string;
  implemented: boolean;
  call(input: RuntimeCallInput): Promise<RuntimeCallResult>;
  health?(runtime: RuntimeDescriptor, opts?: { timeoutMs?: number })
    : Promise<RuntimeHealthResult>;   // 新增：健康检查归适配器，不再按类型硬编码
}
```

```sql
-- 幂等，可重复执行；仅在启用机理模型 Python 执行时添加
ALTER TABLE mechanism_model_invocations
  ADD COLUMN IF NOT EXISTS stdout text,
  ADD COLUMN IF NOT EXISTS stderr text,
  ADD COLUMN IF NOT EXISTS exit_code integer,
  ADD COLUMN IF NOT EXISTS sandbox jsonb;
```

### 10.4 优先级总表

| 工作项 | 优先级 | 工作量 `[估算]` | 验收 |
|---|---|---|---|
| 形态 1 补 rlimit（`ulimit -t/-u`）+ 并发闸门 + 孤儿清扫 | **P0** | 2–3 人日 | 本机单测 + 目标机 CPU/进程数限制实测 |
| bwrap 直接进 `code-exec.ts` + 探测/回退 | **P1** | 3–5 人日 | 目标机五项隔离实测 |
| 独立执行服务 + systemd 加固 + 平台客户端 + `__code_exec__` 扩展 | **P2** | 4–6 人日 | 本机契约 + 目标机隔离双验收 |
| runtime 契约扩展 + invocations 列（仅机理模型需要 Python 时） | **P1（条件）** | 3–5 人日 | 机理模型版本跑对象输出 |
| Docker backend 切换 + 悬挂容器清扫 | **P3（有条件）** | 3–5 人日 | 仅在备选触发条件满足时 |
| zygote / worker 池（numpy/pandas 摊销） | **P4** | 3–5 人日 | 冷启动与内存实测 |
| Pyodide / Jupyter | 不排期 | — | 需求成立再评估 |

---

## 11. 本机可验证 vs 目标机验证

### 11.1 本机（Windows，无容器）现在就能验证

| 可验证内容 | 怎么验 |
|---|---|
| 执行器 HTTP 契约 | 本机起一个假执行器（Python/Node 均可），验证请求体、响应体、超时、429/503、`output` 任意 JSON |
| 平台客户端与记录 | `runCodeNode` 改调客户端后，用单测验证 `__code_exec__` 的 stdout/stderr/duration/exit_code/backend/sandbox 字段；工作流 run detail 能读回 |
| 错误映射 | 执行器返回超时/拒绝/非法输出/不可用，平台分别映射成 `CODE_TIMEOUT` / `CODE_REJECTED` / `CODE_INVALID_OUTPUT` / `EXECUTOR_UNAVAILABLE` |
| 并发闸门 | 并发发起 N>上限 的请求，验证排队而非打满 |
| bwrap / docker 命令构造 | 把 argv 生成函数抽出来做快照测试：参数集合、顺序、`--unshare-all` 必须存在、`--share-net` 必须不存在 |
| runtime 契约扩展（若做 P1） | 单测：数值输出仍走 `outputs`；对象输出走 `structured`；`health` 走适配器方法 |
| DDL 幂等（若做 P1） | 本地 PG 连跑两次 `ADD COLUMN IF NOT EXISTS`，确认无报错 |

### 11.2 只能在 openEuler 上验证（本机不可替代）

| 只能目标机验证 | 为什么 |
|---|---|
| 断网实效 | Windows 没有 user/network namespace；本机只能验证命令构造 |
| 内存 / CPU / 进程数限制 | 依赖 cgroup v2 与 rlimit 的实际内核行为 |
| 只读根 | 依赖 bwrap bind 语义与 SELinux 标签 |
| SELinux AVC | 本机没有 SELinux enforcing |
| Docker 冷启动 / 悬挂容器 | 本机无 docker |
| numpy/pandas 导入耗时与 zygote 效果 | 依赖目标机 CPU 与包版本 |
| `ulimit -v` 对科学计算库的副作用 | 本机无法代表目标机库栈 |

**判定规则**：本机通过只代表"契约与接口层正确"；任何"隔离达标"的结论必须由 §9.5 的运行时计数（`nr_throttled` / `oom_kill` / `pids.events`）与 §9.6 的 AVC 检查共同支撑。

---

## 12. 独立执行服务 + bwrap vs 每次调用 oneshot 容器：明确取舍

| 维度 | 独立执行服务 + bwrap | 每次调用 oneshot 容器 | 取舍 |
|---|---|---|---|
| **运维复杂度** | 1 个 systemd 单元 + 1 个二进制 + 1 份 venv；无 daemon、无镜像、无容器清扫 | docker daemon + 镜像构建/导入 + 悬挂容器清扫 + SELinux 标签维护 + 镜像漏洞治理 | **bwrap 明显更低**。容器多出的是一条完整镜像供应链，不是"多一个参数" |
| **冷启动** | `[估算]` bwrap 10–40 ms + Python 20–60 ms（未预热 import 另计） | `[估算]` 300–800 ms（本地镜像已存在）；镜像未预热更久 | **bwrap 明显更低**。工作流多个 code 节点时，容器会把秒级开销叠加成数秒 |
| **镜像/依赖分发（无 wheelhouse）** | 宿主 venv 或 dnf 包；升级=重装 venv，可用内网 dnf 源，不产出镜像 | 构建期必须联网 pip/dnf；无 wheelhouse 只能 `docker save/load` 或内网 registry，每次依赖变更都要重传大镜像 | **bwrap 明显更低**。"无 wheelhouse"恰好打中容器路径最痛的一环 |
| **平台侧接入成本** | 新增执行器服务 + HTTP 客户端（P0）；若要接 `invokeModel` 还要扩契约（P1） | 若直接嵌进 `code-exec` 只需加一个 `buildCommand` 分支，短期更省；但无独立扩容，服务化后接入成本与 bwrap 持平 | **短期容器略省，长期持平**；省下的那点接入成本不足以抵消前三维的差距 |

**结论（不两边讨好）**：**主路径选"独立执行服务 + bubblewrap"**。理由是它在运维、冷启动、无 wheelhouse 下的依赖分发三项上都占优，而平台接入成本只在"把容器直接塞进 code-exec"这一种临时做法下才更低。

**什么情况下才改选容器（明确触发条件，满足任意一条）**：

1. 脚本作者是**不可信外部用户**，需要比"命名空间 + rlimit + 只读根"更强的边界（容器 + seccomp + 镜像最小化）。
2. 需要**按租户隔离依赖版本**（不同租户 numpy/pandas 版本不同），bwrap 的单一只读 venv 做不到。
3. 组织已经有成熟的容器平台与镜像流水线，镜像分发不再是新增成本。

不满足以上条件时，**不要同时上两套 backend**：双 backend 会让测试矩阵、故障排查、文档全部翻倍，收益只是"看起来更灵活"。

---

## 13. 附：本文事实与推断索引

| 类型 | 条目 |
|---|---|
| `[核实]` | `code-exec.ts` 全部执行路径、限制项、能力探测；`runtime/index.ts` 注册与健康检查分支；`types.ts` 输出类型；`rest.ts` 输出数值化与重试；`mechanism.ts` 分流与调用记录字段；`engine.ts` code 节点直接调用 `executeCode`；systemd 单元当前只开 `NoNewPrivileges` |
| `[实测]` | 本机 `win32` / Node `v24.19.0` / Python `3.14.6` / 无 docker；沙箱探测 false/false/ast；code 节点正常 257 ms、超时 10124 ms、`CODE_REJECTED` |
| `[估算]` | 各形态冷启动耗时、import 摊销、工作量人日、WASM 体积与性能倍数 |
| `[推断]` | `ulimit -v` 对 numpy 的实际效果；悬挂容器与孤儿进程的具体表现；systemd 加固指令在 openEuler 的可用性；形态 5 重试导致重复执行的风险 |
| `[待实测]` | docker daemon 权限与镜像构建期联网；以 `pyexec` 身份执行 `unshare -n` / `bwrap --unshare-all`；cgroup v2 限额是否真实生效；SELinux AVC 与最小策略；WASM 离线加载；Jupyter 网关形态；numpy/pandas 导入耗时 |
| `[已确认：用户提供]` | python3 / pip / docker / bubblewrap 可安装；cgroup 可升级 v2；SELinux 可为 enforcing；`unshare -n true` 成功；**无法离线 wheelhouse** |
