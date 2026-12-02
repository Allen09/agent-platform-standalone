# 智能体归一管理平台（Agent Unified Management Platform）

面向企业的 AI 智能体统一管理平台：在一个控制台内完成模型接入、技能与工具管理、工作流编排、智能体发布与对外 API、多智能体协作、治理与审计、成本监控，以及带工具调用能力的对话。

## 核心能力

| 模块         | 能力                                                                                                                                                    |
|--------------|---------------------------------------------------------------------------------------------------------------------------------------------------------|
| 模型管理     | 多 Provider 直连（openai / azure / deepseek / qwen / moonshot / doubao / custom）、连通性测试、模型别名与虚拟密钥、本地调用记账                         |
| 机理模型     | 机理 / 混合模型管理、运行服务（HTTP / gRPC）、数据源接入、指标与灰度                                                                                    |
| 技能管理     | Markdown + frontmatter 技能编写、版本与发布状态                                                                                                         |
| 工具管理     | MCP Server 连接（SSE / Streamable HTTP / stdio）、工具列表与调试执行，内置机理工具                                                                      |
| 智能体       | 可仅用提示词、也可绑定工作流；图标、提示词、MCP 与内置工具、可被调用开关、API Key、发布/下线                                                            |
| 对话         | 真实流式输出、智能体选择、按智能体加载工具并执行工具调用、会话历史                                                                                      |
| 多智能体协作 | Teams（协调者 + 成员）、agent_call 内部互调、共享黑板                                                                                                   |
| 治理内核     | 场景准入与版本、策略与灰度、审批、检查点/恢复、告警、配额、审计归档、保留策略                                                                           |
| 文件与多模态 | 上传/下载、配额与过期清理、PDF/DOCX/XLSX/文本解析、图片多模态输入                                                                                       |
| 市场         | 技能 / MCP 工具 / 工作流模板的发布、浏览、安装与撤销                                                                                                    |
| 运维         | RBAC、审计日志、成本监控报表、健康检查、进程内调度器                                                                                                    |

## 技术栈

- **框架**：Next.js 16（App Router）+ React 19
- **语言**：TypeScript 5（strict）
- **UI**：shadcn/ui（Radix UI）+ Tailwind CSS v4 + Lucide React
- **状态**：Zustand（页面级）/ React hooks（局部）
- **画布**：React Flow 11
- **图表**：Recharts
- **数据库**：PostgreSQL（`pg` 直连，无 ORM）
- **LLM**：内置 OpenAI 兼容直连适配层（Azure/DeepSeek/Qwen 等），LiteLLM 仅历史兼容
- **文件解析**：unpdf / mammoth / exceljs
- **运行时**：Node.js 20+，pnpm 9+
- **调度**：进程内 60s tick（跨实例 `pg_advisory_lock` 互斥）

## 快速开始

### 1. 前置条件

- Node.js 20+（推荐 22/24）
- pnpm 9+（仓库强制 pnpm，使用 npm/yarn 会报错）
- PostgreSQL 14+，已创建空库

### 2. 配置环境变量

```bash
cp .env.example .env
```

至少填写：

```env
DATABASE_URL=postgresql://postgres:密码@127.0.0.1:5432/agent_platform?sslmode=disable
AUTH_SECRET=至少32位随机字符串
# 可选
PORT=3000
HOSTNAME=0.0.0.0
LLM_MODE=auto
LLM_DEFAULT_MODEL=
```

生成密钥：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 3. 初始化与启动

```bash
pnpm install
pnpm db:init           # 幂等执行 migrations/*.sql（基础表）
pnpm dev               # 开发模式（默认 5000 端口，可用 PORT 覆盖）
```

开发模式热更新；首次登录会自动补齐用户/团队/审计/智能体等运行期表，并播种管理员与默认团队。

### 4. 生产（单机自托管）

```bash
pnpm build:standalone  # next build（output: standalone）+ 复制 static/public
pnpm start             # 跨平台启动 .next/standalone/server.js（自动加载 .env 并校验）
```

启动器默认监听 `0.0.0.0:3000`，可通过 `HOSTNAME` / `PORT` 覆盖。

### 5. 默认账号

| 账号 | 密码 | 角色 |
| --- | --- | --- |
| `admin@platform.local` | `Admin@2026` | admin |

角色：`admin`（全部）、`member`（可写，按所有者限制）、`viewer`（只读）。

## 常用脚本

| 命令 | 说明 |
| --- | --- |
| `pnpm dev` | 开发模式（默认 5000 端口） |
| `pnpm build` | 云端构建（tsup 打包自定义 server） |
| `pnpm build:standalone` | 单机 standalone 构建 |
| `pnpm start` | 启动 standalone 服务（自动加载 `.env` 并校验） |
| `pnpm start:legacy` | 历史自定义 server 启动 |
| `pnpm db:init` | 执行 `migrations/*.sql` |
| `pnpm ts-check` | TypeScript 类型检查 |
| `pnpm lint:build` | ESLint（仅 error） |
| `pnpm validate` | tsc + eslint + stylelint 并行校验 |
| `pnpm test` | Node 原生测试（safe-expr / 文件 / 调度 / 内核 / 引擎等 339 项） |
| `pnpm test:e2e` | Playwright 端到端测试 |

## 目录结构

```
src/
├── app/                        # Next.js App Router
│   ├── page.tsx                # 工作台概览
│   ├── models/                 # 模型管理
│   ├── mechanism-models/       # 机理模型（含 [id] 详情）
│   ├── mechanism-runtimes/     # 运行服务
│   ├── mechanism-data-sources/ # 数据源
│   ├── skills/                 # 技能管理（含 [id] 编辑）
│   ├── tools/                  # MCP 工具与连接
│   ├── agents/                 # 智能体（创建 / 发布 / API Key）
│   ├── workflow/               # 工作流画布、配置面板、节点库、调度
│   ├── chat/                   # 对话（侧边栏 / 消息区 / store）
│   ├── teams/                  # 多智能体团队
│   ├── marketplace/            # 技能 / 工具 / 工作流模板市场
│   ├── files/                  # 文件管理
│   ├── kernel/                 # 治理内核、策略、场景工坊、自检
│   ├── users/ teams/ audit/ monitor/ system/
│   ├── login/ change-password/
│   └── api/v1/                 # REST API
│       ├── models/ model-aliases/ virtual-keys/ skills/
│       ├── mcp/{tools,connections}/ mechanism-*/
│       ├── workflows/          # 工作流、版本、运行、事件、调度
│       ├── chat/               # 会话与流式对话
│       ├── agents/             # 智能体 CRUD/发布/Key
│       ├── teams/ marketplace/ files/
│       ├── kernel/             # 治理内核相关接口
│       ├── monitor/ audit-logs/ users/ auth/
│       ├── external/agents/[agentId]/invoke/  # 对外调用（API Key）
│       └── internal/           # 内部维护端点（审计、文件能力预热等）
│
├── components/
│   ├── layout/                 # 侧边栏 / 顶栏
│   ├── kernel/                 # 内核审批与认领视图
│   ├── mechanism/              # 机理面板
│   ├── users/                  # 用户管理
│   └── ui/                     # shadcn/ui 基础组件
│
├── lib/
│   ├── auth.ts access.ts roles.ts       # 鉴权 / RBAC
│   ├── audit.ts                          # 审计
│   ├── db.ts                             # pg 连接与查询
│   ├── litellm.ts                        # LLM 统一入口（gateway/local/auto）
│   ├── llm/                              # 直连适配层 + 记账 + 结构化输出
│   ├── agents.ts                         # 智能体 / API Key / Teams
│   ├── agent-tools.ts                    # 对话工具集（内置 + MCP）
│   ├── mcp-execute.ts                    # MCP 连接工具执行
│   ├── files.ts storage.ts file-*.ts     # 文件存储 / 解析 / 配额 / 清理
│   ├── code-exec.ts                      # 沙箱代码执行（python/javascript）
│   ├── safe-expr.ts                      # 模板与安全表达式
│   ├── data-sources.ts mechanism*.ts     # 机理模型与数据源
│   ├── marketplace.ts scheduler.ts cron.ts
│   ├── llm-references.ts health.ts utils.ts api.ts types.ts
│   └── runtime/ formula/                 # 运行服务 / 公式引擎
│
├── kernel/                     # 治理内核（场景、策略、审批、检查点、审计归档…）
├── scenarios/                  # 内置场景（expense 报销、canvas）
└── hooks/
```

## API 约定

统一响应：

```ts
interface ApiResponse<T = unknown> {
  code: number; // 0 = 成功
  msg: string;
  data: T;
}
```

- **平台接口** `/api/v1/*`：登录态（Cookie）+ RBAC；写操作通常要求 `member+`，管理接口要求 `admin`。
- **对外接口** `/api/v1/external/agents/{agentId}/invoke`：仅接受 `Authorization: Bearer sk-agent-xxx` 或 `X-Api-Key`，不信任平台 Cookie；要求智能体已发布。
- 分页参数统一 `page` / `page_size`，返回 `{ list, total, page, page_size }`。
- 工作流运行事件通过 SSE 推送（`node_started` / `node_completed` / `node_failed` 等）。

## 智能体与工具

- 智能体可绑定工作流，也可**只配置提示词**直接对话/被调用。
- 配置项：图标、名称（≤20）、提示词（≤10000）、可被其他智能体调用、MCP Servers（多选）、内置工具（阅读 / 编辑 / 终端 / 预览）。
- 对话时按智能体配置加载工具，模型可发起工具调用（最多 4 轮决策），内置工具实际读写平台文件、在沙箱执行代码。
- 工作流中的 `agent_call` 节点只列出勾选「可被调用」的智能体；被调智能体未绑定工作流时按提示词直接调用模型。

## 开发规范

- TypeScript strict，避免 `any`；路径别名 `@/` 指向 `src/`。
- 优先复用 `src/components/ui/` 的 shadcn 组件。
- 文件名 kebab-case，组件 PascalCase，变量 camelCase。
- 服务端组件优先；需要交互时使用 `'use client'`。
- 新增环境变量需同步更新 `.env.example` 并在本轮涉及的 README/AGENTS 中说明。

## 部署要点

- 运行期只用 `pg` 直连 PostgreSQL；不依赖 Supabase 专属能力。
- 成本记账表 `llm_usage_logs` 由 `migrations/002_llm_usage_logs.sql` 创建。
- 文件二进制默认写入 `var/files`（`FILE_STORAGE_DIR`），可切换 S3 兼容存储；多实例需共享存储。
- `LLM_MODE=auto` 为默认，按 `models` 表直连；`gateway` 仅旧部署兼容。
- 启动脚本：`scripts/start-standalone.mjs`（加载 `.env`、校验必需变量、启动）、`scripts/db-init.mjs`、`scripts/postbuild-standalone.mjs`、`scripts/gen-scenarios.mjs`。

## 相关文档

- [AGENTS.md](./AGENTS.md)：模块细节、数据模型、接口清单与关键实现说明
- [DESIGN.md](./DESIGN.md)：视觉与交互设计说明
