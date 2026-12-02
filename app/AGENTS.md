# 智能体归一管理平台 - AGENTS.md

## 项目概览

**智能体归一管理平台 (Agent Unified Management Platform)** 是一个企业级 AI 智能体管理系统，提供模型管理、技能管理、MCP 工具管理、Workflow 编排和对话能力的一站式平台。

### 版本技术栈

- **Framework**: Next.js 16 (App Router)
- **Core**: React 19
- **Language**: TypeScript 5
- **UI 组件**: shadcn/ui (基于 Radix UI)
- **Styling**: Tailwind CSS 4
- **状态管理**: Zustand
- **流程图**: React Flow
- **图标**: Lucide React
- **Markdown**: @uiw/react-md-editor + react-markdown
- **数据库**: PostgreSQL（`pg` 直连，无 ORM；`migrations/*.sql` + 运行期幂等 ensureSchema）
- **图表**: Recharts（成本监控）
- **文件解析**: unpdf（PDF）/ mammoth（DOCX）/ exceljs（XLSX）
- **运行服务**: gRPC（@grpc/grpc-js）+ REST
- **调度**: 进程内 60s tick，跨实例 `pg_advisory_lock` + 心跳租约

### 设计风格

- **主题**: 深色科技风格（深空蓝灰底色 + 蓝紫色主色调）
- **布局**: 左侧导航 + 顶部栏 + 主内容区的经典中后台布局
- **细节**: 毛玻璃效果、渐变点缀、精致的微交互

## 目录结构

```
src/
├── app/
│   ├── layout.tsx                # 根布局（侧边栏+顶栏）
│   ├── page.tsx                  # 首页/工作台概览
│   ├── globals.css               # 全局样式 + Tailwind 配置
│   │
│   ├── models/                   # === 模型管理模块 ===
│   │   ├── page.tsx              # 模型列表页
│   │   ├── model-edit-dialog.tsx # 模型新增/编辑模态框
│   │   ├── alias-manager.tsx     # 模型别名管理
│   │   └── virtual-key-manager.tsx # 虚拟密钥管理
│   │
│   ├── skills/                   # === 技能管理模块 ===
│   │   ├── page.tsx              # 技能列表页
│   │   └── [id]/page.tsx         # 技能编辑页（Markdown+frontmatter）
│   │
│   ├── tools/                    # === MCP 工具管理模块 ===
│   │   ├── page.tsx              # 工具列表+详情+调试
│   │   ├── tool-debug-panel.tsx  # 工具调试面板
│   │   └── connection-manager.tsx # MCP 连接管理
│   │
│   ├── workflow/                 # === Workflow 编排模块 ===
│   │   ├── page.tsx              # 画布页面
│   │   ├── workflow-canvas.tsx   # 画布主体（React Flow）
│   │   ├── workflow-store.tsx    # 画布状态管理 (Zustand)
│   │   ├── custom-node.tsx       # 自定义节点组件
│   │   ├── node-palette.tsx      # 左侧节点库面板
│   │   └── config-panel.tsx      # 右侧节点配置面板
│   │
│   ├── chat/                     # === 对话界面模块 ===
│   │   ├── page.tsx              # 对话主页面
│   │   ├── chat-sidebar.tsx      # 历史会话侧边栏
│   │   ├── chat-main.tsx         # 消息列表+输入区
│   │   └── chat-store.ts         # 对话状态管理
│   │
│   ├── users/                    # === 用户管理模块 (admin) ===
│   │   └── page.tsx              # 用户列表/新建/编辑/重置密码/禁用
│   │
│   ├── audit/                    # === 审计日志模块 (admin) ===
│   │   └── page.tsx              # 审计日志查询/筛选/汇总/CSV导出
│   │
│   ├── monitor/                  # === 成本监控模块 (admin) ===
│   │   └── page.tsx              # 成本报表仪表盘（recharts）
│   │
│   ├── agents/                   # === 智能体模块 ===
│   │   └── page.tsx              # 列表/新建/编辑/发布/下线/API Key/调用示例（编辑页含页内 MCP 添加）
│   │
│   ├── mechanism-models/         # === 机理模型 ===
│   │   ├── page.tsx              # 列表
│   │   └── [id]/page.tsx         # 详情（版本/指标/灰度）
│   ├── mechanism-runtimes/       # === 运行服务（REST/gRPC）===
│   ├── mechanism-data-sources/   # === 数据源 ===
│   │
│   ├── files/                    # === 文件管理 ===
│   │   └── page.tsx              # 配额、列表、下载/删除、admin 存储概览与清理
│   ├── marketplace/              # === 模板市场 ===
│   │   └── page.tsx              # 技能/工具/工作流模板 发布·浏览·安装·撤销
│   ├── teams/                    # === 多智能体团队 ===
│   │   └── page.tsx              # 团队 CRUD、成员、coordinator、发起运行、黑板轨迹
│   ├── kernel/                   # === 治理内核 ===
│   │   ├── page.tsx              # 实例/审批/事件/容量
│   │   ├── policies/page.tsx     # 策略、灰度、变更与回滚
│   │   ├── scenario-factory/page.tsx # 场景工坊
│   │   └── diagnostics/page.tsx  # 解码自检
│   │
│   ├── login/                    # === 登录页 ===
│   │   └── page.tsx
│   │
│   ├── change-password/          # === 修改密码页 ===
│   │   └── page.tsx
│   │
│   ├── system/                   # === 系统设置模块 ===
│   │   └── page.tsx              # Agent配置/用户管理/系统设置
│   │
│   └── api/v1/                   # === REST API（登录态 + RBAC）===
│       ├── models/ model-aliases/ virtual-keys/ skills/   # 列表/详情/测试/增删改
│       ├── mcp/{tools,connections}/                     # 工具列表/详情/执行、连接新增/重连
│       ├── mechanism-{models,runtimes,data-sources,tools}/
│       ├── workflows/            # 工作流 CRUD、草稿、版本/回滚/差异、运行、事件、检查点、调度
│       ├── chat/                 # sessions（会话 CRUD）+ chat（SSE 流式对话）
│       ├── agents/               # 智能体 CRUD/发布/下线/API Key
│       ├── teams/                # 团队 CRUD、成员、发起运行
│       ├── marketplace/          # 发布/列表/详情/安装/卸载/撤销
│       ├── files/                # 上传/列表/下载/删除/清理
│       ├── kernel/               # 治理内核：场景/版本/实例/审批/策略/灰度/告警/配额/审计归档/保留等
│       ├── monitor/              # 成本监控（admin）
│       ├── audit-logs/ users/ auth/ health/
│       ├── internal/             # 审计落库、文件能力预热等内部端点
│       └── external/agents/[agentId]/invoke/            # 对外调用（API Key，不信任 cookie）
│
│   ├── middleware.ts              # 全局中间件（登录态+RBAC+页面重定向）
│
├── components/
│   ├── layout/                   # 布局组件
│   │   ├── app-sidebar.tsx       # 左侧主导航栏
│   │   └── top-bar.tsx           # 顶部工具栏
│   └── ui/                       # shadcn/ui 组件库
│
├── lib/
│   ├── types.ts                  # 全局类型定义
│   ├── api.ts                    # API 客户端封装
│   ├── db.ts                     # PostgreSQL 连接池 / queryDb
│   ├── auth.ts access.ts roles.ts # 鉴权（密码哈希/会话 Token/Cookie）与 RBAC
│   ├── audit.ts                  # 审计（audit_logs / 脱敏 / recordAudit）
│   ├── litellm.ts                # LLM 统一入口（gateway/local/auto，直连优先；支持 tools/tool_calls）
│   ├── llm/
│   │   ├── types.ts              # 直连适配层类型（ProviderConfig / LlmMessage / LlmToolCall / NormalizedRequest）
│   │   ├── provider/
│   │   │   ├── index.ts          # provider → 适配器工厂
│   │   │   └── openai-compatible.ts # OpenAI 兼容 + Azure 适配器（透传 tools、解析 tool_calls）
│   │   ├── usage.ts              # 本地记账（llm_usage_logs，按 models 单价计算成本）
│   │   ├── monitor.ts            # 监控时间范围解析
│   │   └── structured-output.test.ts
│   ├── agents.ts                 # 智能体 / API Key / Teams（agents、agent_api_keys、teams、team_members）
│   ├── agent-tools.ts            # 对话工具集：内置 read/edit/terminal/preview + MCP 工具展开与执行
│   ├── mcp-execute.ts            # MCP 连接类工具执行（执行路由与对话共用）+ input_schema 归一化
│   ├── files.ts storage.ts       # 文件对象、上传/读取/删除、本地磁盘 / S3 存储
│   ├── file-refs.ts file-parse.ts file-runtime.ts file-capability.ts file-maintenance.ts
│   ├── code-exec.ts              # 沙箱执行（python / javascript）
│   ├── safe-expr.ts              # 模板渲染与安全表达式求值
│   ├── data-sources.ts data-source-status.ts mechanism*.ts  # 机理模型 / 数据源 / 灰度 / 指标 / 漂移
│   ├── marketplace.ts            # 技能 / MCP 工具 / 工作流模板市场
│   ├── scheduler.ts cron.ts      # 定时调度（跨实例锁与心跳）
│   ├── llm-references.ts health.ts admin-pages.ts utils.ts
│   ├── runtime/                  # 运行服务（REST / gRPC）
│   └── formula/                  # 公式解析与求值
│
├── kernel/                       # 治理内核（场景准入/版本、策略与灰度、审批、检查点恢复、沙箱、配额、审计归档、保留…）
├── scenarios/                    # 内置场景（expense 费用报销、canvas）
└── hooks/                        # 自定义 Hooks
```

## 模块功能说明

### 1. 模型管理 (Model Gateway)
- **列表页**: 名称/Provider/Model Name/状态/今日调用量/今日成本；支持搜索、筛选、排序、分页
- **新增/编辑**: 完整模型配置（Provider、API Base/Key、超时、重试、退避算法、token 价格）；保存只写平台库，不再同步注册到 LiteLLM 网关
- **密钥安全**: 加密存储，界面仅显示后四位
- **测试连接**: 一键测试连通性并反馈延迟（`LLM_MODE=local/auto` 时直连厂商）
- **模型别名**: 别名绑定多个物理模型，支持权重/优先级配置
- **虚拟密钥**: 绑定用户/团队，月度预算上限，使用统计

### 2. 技能管理 (Skills)
- **列表页**: name/description/version/category/tags/状态/最后修改时间；分页、模糊搜索、多维度筛选
- **编辑页**: Markdown 编辑器（左编辑右预览）+ YAML frontmatter 可视化表单
- **表单校验**: name 必填、小写字母数字连字符 3-50 位；description 10-500 字
- **状态管理**: Draft（草稿，不可被引用）/ Published（已发布，可引用）
- **版本管理**: SemVer 版本号，版本历史，支持回滚

### 3. MCP 工具管理
- **工具列表**: 名称/描述/参数数量/来源服务/可见性/状态；搜索筛选
- **工具详情**: inputSchema 参数定义、今日调用量/成功率/平均耗时
- **启用/禁用**: 一键切换工具状态
- **调试面板**: 根据 schema 动态生成表单，执行并展示返回结果
- **连接管理**: MCP Client 连接外部服务器（STDIO/SSE/Streamable HTTP）；智能体编辑页可直接新增连接（创建后自动勾选到当前智能体）
- **连接状态**: 已连接/断开/错误，支持手动重连
- **执行边界**: 机理工具真实执行；MCP 连接类工具当前为桩实现（`src/lib/mcp-execute.ts` 统一入口，接入 SDK 后替换）

### 4. Workflow 编排画布
- **可视化画布**: 基于 React Flow，节点拖拽、连线、删除
- **交互**: Ctrl+滚轮缩放、空格+拖拽平移、选中节点可删除
- **节点类型**: Start（输入变量）、End（输出）、LLM（模型+技能+提示词）、Tool（MCP工具+参数）、Parallel（并行分支）、Join（汇聚）、Subgraph（子图）、AgentCall（调用 Agent）、Blackboard（共享黑板读写）
- **配置面板**: 右侧三 Tab（参数/设置/备注）
- **节点操作**: 复制/粘贴/删除/禁用/重命名
- **变量引用**: `{{node_id.field}}`、`{{sys.query}}`、`{{env.VAR}}`、子图内 `{{parent.x}}` 语法
- **图校验**: 节点ID唯一、恰一个Start、至少一个End、边引用有效；Parallel 分支入口存在、绑定 Join 合法；Join 至少 2 条入边；Subgraph 引用工作流存在、不能引用自身且至多 1 条出边；分支必须汇入其绑定 Join
- **执行**: frame 化 `runChain` 驱动，普通段线性推进，进入 Parallel 时用 `Promise.all` 真并发执行各分支链；写操作统一经 `setScopeValue` 落到 `scope.vars`（`context` 为只读作用域视图，仅用于求值）
- **并行/汇聚 (Parallel/Join)**: Parallel 显式 `branches[]`（或由出边推导），绑定 Join（`join_for` / `__join__` handle / 约定命名）；**策略字段多词归一**（`join_policy` / `concurrency_policy` / `wait_type` 均识别）：`wait_all`（等全部）/ `wait_first` / `wait_any`（只取首个**成功**分支，快速失败不触发收敛，全失败才判 failed）/ `race`（取首个**落定**，含失败）/ `wait_n`（达到 N 个成功）。`wait_first/wait_any` 与 `race` 行为可区分。**多错误策略**仅对 wait_all 生效，读写 `parallel.error_policy`（兼容 `join.on_multiple_errors`）：`fail_run`（有分支失败整体 failed）/ `ignore`（继续，失败分支聚合 status=failed/output=null/error 保留）/ `partial`（同 ignore，保留成功分支继续）；失败聚合分支 output=null+error+`leaf_node_id`。`buildJoinOutput` 汇总每分支真实结果 + `wait_type`/`trigger_branch`/`success_count` + `leaf_node_id`；错误信息沿 `ChainResult.error` 透传（race/wait_first 失败路径必须携带 error，否则被当正常 stop）
- **GET 详情**: `data.graph_json` 直接为图本体 `{nodes,edges}`；对历史脏数据（图被意外封一层响应信封 `{code,msg,data:{graph_json}}`）做防御性解包，GET/POST 均保证直出
- **子图 (Subgraph)**: 支持引用其他工作流（`subgraph_mode=workflow_ref` + `sub_workflow_id`）或内联图（`inline`）；独立 lexical 作用域（可读外层、写不泄漏），`input_mapping` / `output_mapping`，子图 End 的最终输出在子作用域存为 `__finalOutput__` 供映射；嵌套深度上限 + 递归环检测（`collectAncestorWorkflowIds`）；每次调用生成 `subgraph_instance_id`（如 sgrun_xxx），子节点以其为 `parent_node_run_id` 支持下钻
- **引用删除保护**: 删除工作流前经 `findWorkflowReferences` 检查是否被其它工作流 Subgraph 节点（workflow_ref）引用，被引用时返回 409 并附引用方 id，禁止删除（不做 FK CASCADE）
- **可观测**: node_started/completed/failed 事件携带 `scope_path` / `container_id` / `branch_id`；`workflow_branch_runs` 表记录并行分支；节点成功写检查点
- **Schema 迁移**: `engine.ts` ensureSchema 幂等 ALTER/CREATE，新增 node_runs 列（scope_path/container_id/branch_id/subgraph_depth/subgraph_instance_id/sub_workflow_id/parent_node_run_id）与 runs 列（parallel_count/total_branch_count/subgraph_count/active_branches）

### 5. 对话界面
- **真实流式**: 通过 `chatCompletionStream` 直连模型服务并以 SSE 输出（非模拟）；会话与消息落 `chat_sessions` / `chat_messages`
- **智能体选择**: 顶部下拉选择智能体并持久化到 `chat_sessions.agent_id`；顶部与空状态展示智能体头像、名称与描述（开场白），助手气泡使用智能体头像
- **提示词优先级**: 请求 body `agent_id` > 会话绑定 > 默认系统提示词；智能体配置了 `prompt` 时覆盖系统提示词
- **工具调用**: 智能体配置了 `builtin_tools` / `mcp_servers` 时，先非流式最多 4 轮「模型决策 → 执行工具 → 回填结果」，再输出最终答案；首轮失败（如模型不支持 tools）自动回退普通对话
  - 内置工具：`read`（按 file_id 读文本）、`edit`（创建/覆盖文本并返回 file_id）、`terminal`（沙箱执行 python/javascript）、`preview`（返回文件预览链接）
  - MCP 工具：按连接展开 `status=enabled` 的工具，`input_schema` 归一化为函数参数；执行走 `executeMcpConnectionTool`（尚未接入真实 MCP 客户端时返回可读桩错误）
  - 工具执行仅对已登录且非 viewer 开放
- **历史会话**: 侧边栏展示，支持新建/重命名/删除

### 6. 系统设置
- **Agent 配置**: 默认对话 Agent 的完整配置
- **用户管理**: RBAC 角色（管理员 admin / 成员 member / 查看者 viewer）
- **系统状态**: 统计信息、服务状态概览

### 7. 成本监控 / 报表 (Cost Monitor, admin)
- **数据源**: 本地 `llm_usage_logs` 表（每次 LLM 调用由 `src/lib/llm/usage.ts` 落账），**不再依赖 LiteLLM 管理 API**
- **执行模式** (`LLM_MODE`): `local` / `auto`（默认，按 models 表直连模型服务，找不到可用模型直接报清晰错误）/ `gateway`（历史兼容，仅在旧部署显式设置时启用）；直连支持 openai / custom / deepseek / qwen / moonshot / doubao / azure。默认模型由 `LLM_DEFAULT_MODEL` 指定（须为 models 表中可用记录，留空自动取第一条）
- **记账字段**: `model_name` / `model_alias` / `provider` / `source`(chat|workflow|agent_call|test|other) / `stream` / prompt+completion+reasoning+total token / `cost`(按 models 表单价) / `latency_ms` / `status` / `error_type` / user_id+team_id+agent_id+run_id
- **接口**（均 admin-only，member/viewer→403，未登录→401）:
  | 方法 | 路径 | 说明 |
  |------|------|------|
  | GET | `/api/v1/monitor/overview` | 概览（总量/按天趋势/按模型/按团队 + 本地预算/工作流/模型数） |
  | GET | `/api/v1/monitor/spend-logs` | 调用明细（分页 + model/team 过滤） |
  | GET | `/api/v1/monitor/keys` | 虚拟密钥预算（本地记账无 Key 维度，已用取 max(本地已用, 团队本期花费)） |
  | GET | `/api/v1/monitor/models` | 按模型汇总（花费/请求/token） |
- **降级**: 查询异常时返回 500；前端各区块独立加载，单块失败不影响其他区块
- **前端** (`/monitor`): recharts 仪表盘（数据源徽章「本地记账」、范围选择器、概览卡片、趋势图、模型分布、预算表、明细分页）

### 8. 智能体 / 对外 API (Agent Publish)
- **数据表**: `agents`（meta/config/状态/发布版本）+ `agent_api_keys`（仅存 sha256 哈希 + 前缀，明文不落库）
- **配置项** (`config`): `icon`（图片 data URL 或 emoji）、`prompt`（≤10000）、`callable`（可被其他智能体调用）、`mcp_servers`（连接 id 数组）、`builtin_tools`（read/edit/terminal/preview）、`input_schema`、`timeout_ms`、`model`（可选，纯提示词智能体使用的模型别名）
- **工作流可选**: `agents.workflow_id` 可为空（迁移 037）；为空时该智能体为纯提示词智能体，对话或被 `agent_call` 调用时直接按提示词调用模型，不做工作流图解析
- **状态机**: draft（草稿）→ published（已发布）→ unpublished（已下线）
- **发布版本锁定**: 绑定工作流时，发布可选指定版本；未指定则优先档案已锁定版本 > 工作流当前版本；执行时按发布锁定版本取 `workflow_versions.graph_json`，取不到回退当前图（`resolveWorkflowGraph`）
- **权限**: admin 全部；member 仅能管理自己创建的（`canManageAgent`）；viewer 只读（写操作 middleware 拦截 403）；已发布 Agent 创建 API Key 需 `member+`
- **对外端点** (`/api/v1/external/agents/{id}/invoke`, 公开): 仅用 `Authorization: Bearer sk-agent-xxx` 或 `X-Api-Key` 鉴权，**不信任平台 cookie**；校验 key（enabled+未过期）→ agent 存在且 published → 2MB body 限制 → input_schema 校验 → 执行同步工作流（默认超时 90s）→ 成功后 `call_count+1`/`last_used_at`；失败语义：无/无效/禁用/过期 key→401，agent 缺失或未发布→404，参数错误→400，超时→500；整个调用链路入审计
- **密钥安全**: 明文仅创建响应返回一次，前端给出立即保存提示；key_hash 用 sha256 存储，索引查询
- **前端** (`/agents`): 列表（状态筛选/搜索/Key 数）；创建/编辑页：图标上传、名称≤20、提示词≤10000、可被调用开关、MCP Servers 多选（页内「添加 MCP Server」弹窗，创建后自动勾选）、内置工具多选、智能生成提示词、高级设置（input_schema/超时）；详情弹窗（发布/下线、调用示例 curl、API Key 创建/启停/吊销、调用次数）

### 9. 多智能体协作运行时 (Teams / Agent Call / Blackboard)
- **AgentCall 节点** (`type='agent_call'`): 字段 `agent_id` / `input_mapping` / `output_mapping`（被调结果用 `{{__finalOutput__}}`）/ `share_blackboard`（默认 true）/ `error_strategy`（`abort` | `fallback` + `agent_fallback_value`）。运行到该节点时在**同一引擎进程内同步执行**：被调 Agent 绑定工作流时复用 `runChain` 执行工作流；未绑定工作流（纯提示词智能体）时按 `config.prompt` 直接调用模型（`executePromptAgentCall`），结果统一为 `{ output }` 供输出映射。两种模式都**不走 HTTP/Bearer**，等待结束再继续。作用域隔离：新建独立子作用域，仅经 input/output mapping 进出，外层变量对被调方不可见。
  - **内部调用 vs 外部调用**：内部 `agent_call` 允许 draft/published/unpublished 任意状态的 Agent，且不需要 API Key；外部 `/api/v1/external/agents/{id}/invoke` 仍要求 published + Bearer/Key 鉴权。绑定工作流时，二者图解析都遵循「发布锁定版本优先，回退当前图」（`resolveAgentGraph`）。
  - 被调内部节点在 `workflow_node_runs` 带 `agent_id`/`agent_name`/`agent_instance_id`/`caller_node_run_id` 标记，agent_call 节点本身落一条 caller 记录；SSE `node_started/completed/failed` 同顶层 run 域，可下钻。
- **Blackboard 节点** (`type='blackboard'`): 数据字段统一在 `data` 顶层：`action`（`set` | `get` | `append` | `merge` | `remove`）、`blackboard_key`（支持简单模板）、`value_expr`、`default_value`（get 缺键兜底）。**校验、节点输入构建、执行器三处必须读取完全相同的字段**。五种操作语义：`set`=覆盖写入；`append`=若 key 不存在先初始化为数组再 push；`merge`=deep object merge（**双方校验**：键现有值（不存在/null 除外）与传入值都必须为普通对象，任一方为 string/number/array/boolean 等非对象 → 抛错并指出实际类型，按 error_strategy 处理，run failed）；`remove`=删除 key（返回被删旧值）；`get`=只读（缺键返回 `default_value`）。**节点输出引用约定**：执行结果（set/append/merge/remove 的返回值、get 的读取值）写入节点自身变量，`{{<bbNodeId>}}` 即取到该值并可再被后续节点引用。`value_expr`/`default_value` 经 `evaluateExprOrConst` 求值：纯 `{{x}}` 取原值、混合模板渲染字符串、以 `{`/`[` 开头的字面量 JSON.parse 为结构化对象（供 merge/set/append）。任意节点可用 `{{blackboard.<key>}}` 或 `{{blackboard['key']}}` 读取（黑板 state 挂在根作用域 `vars.blackboard`，经词法链共享同一可变引用）。保存时校验：非法 `action` → 400（带节点 label+原因）；set/append/merge 缺 `value_expr` → 400；get/remove 缺 `blackboard_key` → 400。
- **黑板隔离与持久化**：一次顶层协作 run 持有一块 `Blackboard`（`runId=rootRunId`），parallel 分支 / subgraph(share) / agent_call(默认) 共用；`share_blackboard=false` 的 agent_call 使用不持久化的独立黑板。每次读写落 `blackboard_ops`（run_id/team_id/op/key/value/by_node/by_agent），run 结束后保留可追溯；`workflow_runs` 详情接口返回 `blackboard_ops`。
- **Teams 数据模型**: `teams` 增列 `coordinator_workflow_id`（可空）+ `config` jsonb；新表 `team_members(team_id, agent_id, role[coordinator|member], added_at, added_by)`，`(team_id,agent_id)` 唯一。一个 team 0..1 coordinator + ≥1 member（发起运行前置校验）。删除 team 级联 team_members 但保留 Agent。
- **接口**（浏览登录即可；创建/编辑/成员增删/发起运行需 member+，viewer→403，未登录→401）:
  | 方法 | 路径 | 说明 |
  |------|------|------|
  | GET/POST | `/api/v1/teams` | 列表（含 member_count/coordinator）/ 新建 |
  | GET/PUT/DELETE | `/api/v1/teams/:id` | 详情（含 members）/ 更新（name/description/coordinator_workflow_id）/ 删除（级联成员） |
  | GET/POST | `/api/v1/teams/:id/members` | 成员列表 / 添加（body agent_id, role） |
  | DELETE | `/api/v1/teams/:id/members/:agentId` | 移除成员 |
  | POST | `/api/v1/teams/:id/runs` | 用 coordinator 工作流发起团队协作 run（异步，返回 run_id），`run_kind='team'` 且带 team_id/root_run_id |
- **引用保护**: 删除 Agent 前检查 `team_members` 与所有工作流图中的 `agent_call.agent_id`，命中即 409 并给出引用方；保存图时路由收集 `knownAgentIds` 异步校验 agent_call 引用存在，非法返回 400（`validateGraph` 同步校验结构：agent_id/key/action 必填）。
- **审计**: `team.create/update/delete/member_add/member_remove/run`、`agent.call`（引擎内按调用结果记录）、`blackboard.op`（仅记录 op/key/by_node/by_agent，value 不进审计避免泄露；敏感值由 sanitizeAuditDetail 统一脱敏、大对象截断）。
- **前端**: 节点库新增「调用 Agent」「黑板」两类，配置面板的 Agent 下拉只列 `config.callable=true` 的智能体（取 `/api/v1/agents`），并支持 mapping JSON、共享黑板、错误策略/fallback 与黑板 action/key/value/default；`/teams` 页面重做：团队 CRUD、成员增删、coordinator 设置、发起运行、运行详情（成员 Agent 节点下钻 + 黑板轨迹表格）。
- **Schema 迁移**: `engine.ts` ensureSchema 幂等新增 blackboard_ops 表、workflow_runs(team_id/root_run_id/run_kind)、workflow_node_runs(agent_id/agent_name/caller_node_run_id/agent_instance_id) 及索引；`ensureTeamsSchema`（@/lib/agents）幂等建 team_members + teams 新列。

### 10. 多模态文件输入 (Files / Multimodal Input)

- **存储模型**：二进制只落存储层（`src/lib/storage.ts`，`local` 磁盘 / `s3` 兼容对象存储），数据库 `public.file_objects` 只存元信息（id/owner/mime/size/sha256/storage_kind/storage_key/status/expires_at）。新上传写入目标由 `FILE_STORAGE_KIND` 决定；无该变量时，配置了 `S3_BUCKET` 自动走 s3，否则 local。存量文件按各自行内 `storage_kind` 读取。
- **上传约束**：白名单 `png/jpeg/gif/webp/pdf/txt/md/csv/json/docx/xlsx`；魔数优先于声明类型；单文件默认 20MB（`MAX_UPLOAD_MB`）；所有者配额与平台总量（`FILE_QUOTA_MB_PER_OWNER` / `FILE_QUOTA_COUNT_PER_OWNER` / `FILE_QUOTA_TOTAL_MB`，0=不限）；默认保留 7 天（`FILE_TTL_DAYS`），`file-maintenance.ts` 定时清理过期文件并回收孤儿文件。
- **接口**：
  | 方法 | 路径 | 说明 |
  |------|------|------|
  | POST | `/api/v1/files` | multipart 上传（字段 `file`），返回文件引用 `{file_id, filename, mime, size_bytes, sha256}`（含配额/过期时间） |
  | GET | `/api/v1/files` | 分页列表（page/page_size/status/scope/owner_type/keyword），返回 quota 与存储概览；admin 可用 `scope=all` |
  | GET/DELETE | `/api/v1/files/:id` | 下载 / 删除文件（删除按行内 storage_kind） |
  | POST | `/api/v1/files/purge` | admin 触发过期/孤儿清理（支持预演 dry_run） |
- **两段式调用**：对外 `POST /api/v1/external/agents/:agentId/invoke` 先上传拿 `file_id`，再在 JSON body 里以 `{ file_id }` 或 `file_id` 引用；Start 节点声明为 `file` 类型的输入接受单个引用或引用数组（数组上限 `MAX_FILES_PER_RUN`，默认 5）。不支持把文件内容 base64 直接塞进 JSON。
- **引擎注入**：`engine.ts` 不静态依赖 `node:fs` / PDF / 表格解析库，只消费注入的 `loadFileBytes`（多模态附件，图片转 data URL）与 `parseFile`（纯文本抽取）。能力实现放 `file-runtime.ts`，通过 `file-capability.ts` 的进程内注册表提供；node 路由进入处理前调用 `registerFileCapabilities()`。定时/自动触发链路由调度器在 tick 内访问内部预热路由 `/api/v1/internal/file-capabilities` 完成注册，保证冷启动后首轮定时任务也能解析文件（`PORT` 需与实际监听端口一致）。
- **file_parse 节点**：`file_source` 支持表达式（`{{start_1.photo}}`）；一次可解析单个 / 数组 / JSON 数组 / 逗号分隔的多个文件（受 `MAX_FILES_PER_RUN` 约束）。支持 PDF（unpdf）、DOCX（mammoth）、XLSX（exceljs，逐 sheet 输出 `【Sheet: 名称】`、单元格制表符分隔）、纯文本。多文件按 `【文件名】\n内容` 拼接，总长度受 `maxChars`（默认 `FILE_PARSE_MAX_CHARS`=200000）约束并标记 `truncated`；单文件保持扁平输出（filename/mime/kind/pages），多文件输出 `files`/`file_count`。单个文件失败时错误包含文件名。
- **审计**：`file.upload/file.download/file.delete/file.purge/file.parse`；`file.parse` 记录 workflow_id/run_id/node_id/file_ids/file_count/truncated/chars，detail 不含文件正文。
- **前端**：`/files` 管理页（配额卡、列表/下载/删除、admin 存储概览与清理预演/立即清理）；工作流配置面板的附件与 `file_parse` 支持文件变量选择与批量提示。

## API 规范

### 统一响应格式
```typescript
interface ApiResponse<T = unknown> {
  code: number;   // 0=成功, 非0=错误
  msg: string;    // 消息
  data: T;        // 数据
}
```

### 分页响应格式
```typescript
interface PaginatedResponse<T> {
  list: T[];
  total: number;
  page: number;
  page_size: number;
}
```

### RESTful 接口列表

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/v1/models` | 模型列表（分页+搜索+筛选） |
| POST | `/api/v1/models` | 新增模型 |
| GET | `/api/v1/models/:id` | 模型详情 |
| PUT | `/api/v1/models/:id` | 更新模型 |
| DELETE | `/api/v1/models/:id` | 删除模型 |
| POST | `/api/v1/models/:id/test` | 测试连接 |
| GET | `/api/v1/model-aliases` | 模型别名列表 |
| POST | `/api/v1/model-aliases` | 新增别名 |
| GET | `/api/v1/virtual-keys` | 虚拟密钥列表 |
| GET | `/api/v1/skills` | 技能列表（分页+搜索+筛选） |
| GET | `/api/v1/skills/:id` | 技能详情 |
| GET | `/api/v1/mcp/tools` | MCP 工具列表 |
| GET | `/api/v1/mcp/tools/:id` | 工具详情 |
| POST | `/api/v1/mcp/tools/:id` | 执行工具 |
| GET | `/api/v1/mcp/connections` | MCP 连接列表 |
| POST | `/api/v1/mcp/connections` | 新增连接 |
| POST | `/api/v1/mcp/connections/:id/reconnect` | 手动重连 |
| GET | `/api/v1/monitor/overview` | 成本概览（admin） |
| GET | `/api/v1/monitor/spend-logs` | 花费明细（admin） |
| GET | `/api/v1/monitor/keys` | 虚拟密钥预算/超支（admin） |
| GET | `/api/v1/monitor/models` | 按模型汇总（admin） |
| GET | `/api/v1/agents` | Agent 列表（分页+状态+搜索） |
| POST | `/api/v1/agents` | 新建 Agent |
| GET | `/api/v1/agents/:id` | Agent 详情（含 keys） |
| PATCH | `/api/v1/agents/:id` | 更新 Agent（名称/描述/工作流/config） |
| POST | `/api/v1/agents/:id/publish` | 发布 Agent |
| POST | `/api/v1/agents/:id/unpublish` | 下线 Agent |
| GET | `/api/v1/agents/:id/keys` | 列出 API Key（不含明文） |
| POST | `/api/v1/agents/:id/keys` | 创建 API Key（明文仅此一次） |
| PATCH | `/api/v1/agents/:id/keys/:keyId` | 启用/禁用 Key |
| DELETE | `/api/v1/agents/:id/keys/:keyId` | 吊销 Key |
| POST | `/api/v1/external/agents/:agentId/invoke` | 对外调用（API Key 鉴权，公开） |
| GET/POST | `/api/v1/chat/sessions` | 会话列表 / 新建（可带 `agent_id`） |
| GET/PATCH/DELETE | `/api/v1/chat/sessions/:id` | 会话详情 / 重命名或切换智能体 / 删除 |
| GET | `/api/v1/chat/sessions/:id/messages` | 会话消息列表 |
| POST | `/api/v1/chat/chat` | 流式对话（SSE；body: messages/model/agent_id） |
| GET/POST | `/api/v1/workflows` | 工作流列表 / 新建 |
| GET/PUT/DELETE | `/api/v1/workflows/:id` | 详情 / 保存（含图校验）/ 删除（含引用保护） |
| POST | `/api/v1/workflows/:id/run` | 运行工作流（同步或异步） |
| GET | `/api/v1/workflows/stream` | 运行事件 SSE |
| GET/POST | `/api/v1/workflows/:id/schedules` | 定时调度列表 / 新建 |
| GET/POST | `/api/v1/teams` | 团队列表 / 新建（member+） |
| GET/PUT/DELETE | `/api/v1/teams/:id` | 团队详情/更新/删除（删除级联成员） |
| GET/POST | `/api/v1/teams/:id/members` | 成员列表 / 添加成员 |
| DELETE | `/api/v1/teams/:id/members/:agentId` | 移除成员 |
| POST | `/api/v1/teams/:id/runs` | 发起团队协作运行（coordinator 工作流） |
| POST | `/api/v1/marketplace/publish` | 发布到市场（member+） |
| POST | `/api/v1/marketplace/items/:id/delist` | 撤销发布（发布者/admin） |
| GET | `/api/v1/marketplace/items` | 市场列表/搜索（登录即可） |
| GET | `/api/v1/marketplace/items/:id` | 市场条目详情（登录即可） |
| POST | `/api/v1/marketplace/items/:id/install` | 安装（member+） |
| POST | `/api/v1/marketplace/items/:id/uninstall` | 卸载（安装者/admin） |
| POST | `/api/v1/files` | 上传文件（multipart，返回 file_id 引用） |
| GET | `/api/v1/files` | 文件列表（分页/状态/归属/关键词 + 配额与存储概览） |
| GET/DELETE | `/api/v1/files/:id` | 下载 / 删除文件 |
| POST | `/api/v1/files/purge` | 过期/孤儿文件清理（admin，支持预演） |

## 技能 / 工具 / 工作流模板市场 (Marketplace)

- **数据表**：`marketplace_items`（kind=skill/mcp_tool/workflow_template，同 kind+source_id 同时仅一条 listed）+ `marketplace_installs`，`src/lib/marketplace.ts` 幂等迁移。**唯一索引 `idx_installs_unique_active` 限定 `installed_kind IN ('skill','mcp_tool')`，workflow_template 允许多实例化**（迁移内含旧索引检测重建，避免旧 `WHERE status='installed'` 索引阻塞多实例）。
- **发布**：kind=skill 需技能已 published，快照携带 content/references/scripts/assets 全量（内容型，安装成独立副本）；kind=mcp_tool 快照仅含 name/description/input_schema/source_service/connection 非敏感元信息，**不携带任何密钥**（无依赖连接工具可直接安装，需凭证连接安装后置 disconnected 引导补凭证）；kind=workflow_template 读 workflows 用 `validateGraph` 校验图，快照 `payload_snapshot` 存规范化 graph_json（LLM 节点仅 model_alias，经 `sanitizeGraph` 递归清掉 api_key/secret/token 等键）+ `publish_version`（发布时版本锁定）+ node_count/node_types/input_vars，**图结构与版本在发布时锁定**，同源复用更新现有 listed 条目。
- **安装**：技能→在本地创建独立副本（不同 id，内容一致，tags 打 market: 标记，status=draft）；工具→无连接直接克隆可调用，有连接克隆连接副本；**workflow_template→为当前用户创建独立可编辑工作流副本（`{模板名} 的副本`，graph_json 取自快照，owner_id=当前用户，draft，current_version=NULL），每次实例化插入一条 installs 记录且 install_count+1，无幂等拦截**。重复安装技能/工具幂等。
- **卸载/删除实例**：技能/工具走 uninstall（删本地副本与连接，install_count-1）；**workflow_template 删实例走现有 `DELETE /api/v1/workflows/{id}`（级联删除 runs），不减 install_count**（累计使用次数）。
- **浏览**：仅 listed；列表/详情不返回快照全量与密钥，附当前用户 installed/used 状态；workflow_template 列表带 node_count/node_types、详情带 input_vars/publish_version/snapshot_locked 概览；支持 kind/category/q/tag 过滤、最热/最新排序、分页。
- **权限**：浏览/详情登录即可；发布/安装/卸载/撤销需 member+（viewer→403）；delist 仅发布者或 admin；未登录→401。
- **审计**：marketplace.publish/delist/install/uninstall，detail 不含敏感字段。
- **前端 `/marketplace`**：统一首页，全部/技能/工具/工作流模板 tab（types 徽章与图标区分）、分类/标签/关键词搜索、最热/最新排序、卡片网格；workflow_template 卡片显示节点数+「使用模板」主按钮（stopPropagation），详情弹窗展示节点类型/入口变量 + 「使用此模板」（已使用过 小标记不置灰）+ 撤销发布；publish 弹窗支持 技能/工具/工作流模板 三类源（模板源取 `/api/v1/workflows`）；**/workflows 画布工具栏新增「发布为模板」入口**（跳 `/marketplace?kind=workflow_template&publish=1` 直接打开发布弹窗）。侧边栏「市场」入口。

## 构建与运行

### 预览（开发）

```bash
# 安装依赖
pnpm install

# 开发模式
pnpm run dev

# 云端生产构建（自定义 server，tsup 打包 dist/server.js）
pnpm run build

# 云端生产启动（dist/server.js）
pnpm run start:legacy
```

### 单机自托管（standalone，Windows / macOS / Linux 通用）

```bash
pnpm install
pnpm run db:init              # 幂等初始化基础表（migrations/*.sql）
pnpm run build:standalone     # next build（output:standalone）+ 复制 static/public
pnpm run start                # 启动 .next/standalone/server.js，默认 0.0.0.0:3000
```

- 配置全部 env 化，复制 `.env.example` 为 `.env`：必需 `DATABASE_URL`（普通本地 PostgreSQL，`sslmode=disable`）、`AUTH_SECRET`（>=32 位，缺失/过短启动器直接中文报错退出）；`LLM_MODE`（`local` / `auto`，默认 `auto` 直连）、`LLM_DEFAULT_MODEL`（默认模型，须为 models 表中可用记录）、`PORT`、`HOSTNAME` 可选。运行期只用 pg 直连，不依赖 Supabase 专属能力。
- `LITELLM_BASE_URL` / `LITELLM_MASTER_KEY` 已降级为**兼容项**：仅 `LLM_MODE=gateway` 时使用；直连是默认且唯一的生产路径，无需配置，也无需启动 LiteLLM 进程。
- 成本记账表 `llm_usage_logs` 由 `migrations/002_llm_usage_logs.sql` 创建（`pnpm run db:init` 幂等执行）。
- 建表：`pnpm run db:init` 建基础表；users/teams/audit/agents/marketplace/工作流扩展列等由应用 `ensureSchema()` 在首次启动/登录时幂等补齐。
- 播种：仅自动播种管理员 `admin@platform.local / Admin@2026` 与默认团队 `t-default`（`ensureAuthSchema()`，首次登录触发）、`app_settings` 默认行（惰性）；models/model_aliases/wf-default 不自动播种，需界面新增或外部灌 SQL。
- 部署相关脚本：`scripts/postbuild-standalone.mjs`（补齐 standalone 产物）、`scripts/start-standalone.mjs`（加载 .env + 启动前校验 + 启动，跨平台）、`scripts/db-init.mjs`（执行 migrations）、`scripts/gen-scenarios.mjs`（生成内置场景注册表）。

## 开发规范

- **TypeScript**: strict 模式，禁止隐式 any，禁止 as any
- **组件**: 默认使用 shadcn/ui 组件库
- **状态管理**: 页面级状态用 Zustand，局部状态用 useState
- **命名**: 文件名 kebab-case，组件名 PascalCase，变量 camelCase
- **API 调用**: 统一使用 `@/lib/api.ts` 中的封装
- **路径别名**: `@/` 指向 `src/` 目录

## 关键技术点

1. **Hydration 安全**: 所有客户端组件使用 `'use client'` 指令
2. **流式输出**: 对话通过 `chatCompletionStream` 直连模型并以 SSE 输出；工作流运行事件同样走 SSE
3. **桩边界**: MCP 客户端调用（`mcp-execute.ts`）仍为可运行的桩实现，保留接口契约；内置工具与 LLM 直连（`src/lib/llm/provider/*` + tools/tool_calls）均为真实实现，LiteLLM 网关仅作历史兼容保留
4. **类型安全**: 前后端共享类型定义，API 响应有明确类型
