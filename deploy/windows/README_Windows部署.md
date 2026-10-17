# Windows 单机自托管部署指南

本指南指导你在**一台 Windows 机器**上，与本机 PostgreSQL、本机 LiteLLM 网关（OpenAI 兼容，`http://127.0.0.1:4000`）一起运行「智能体归一管理平台」。整个过程不依赖云端开发服务器。

---

## 一、前置依赖

| 依赖 | 版本要求 | 说明 |
| --- | --- | --- |
| Node.js | **20 LTS 或以上**（建议 20.x / 22.x） | 下载：https://nodejs.org/ 。安装后自带 `corepack` |
| PostgreSQL | 14 或以上 | 本机普通 PostgreSQL 即可，无需任何云数据库扩展 |
| pnpm | 10.x | 项目**仅支持 pnpm**；脚本会通过 `corepack` 自动启用，无需手动安装 |
| LiteLLM 网关（可选） | 任意 | OpenAI 兼容，默认 `http://127.0.0.1:4000` |

> 本项目使用 pnpm（`package.json` 有 `only-allow pnpm` 限制），不能用 `npm ci` / `yarn`。

确认 Node 安装成功（新开一个 CMD）：

```bat
node -v
```

---

## 二、创建数据库

在本机 PostgreSQL 中创建一个空数据库（名称自定义，示例 `agent_platform`）：

```bat
psql -U postgres -c "CREATE DATABASE agent_platform;"
```

应用会在初始化阶段幂等建表，**空库即可**，不需要你手动建表。

---

## 三、填写 .env

在项目**根目录**（`package.json` 所在目录）复制环境变量模板：

```bat
copy .env.example .env
notepad .env
```

至少填写两项：

```ini
# 本机 PG，无需 SSL，务必带 sslmode=disable
DATABASE_URL=postgresql://postgres:你的密码@127.0.0.1:5432/agent_platform?sslmode=disable

# Cookie 签名密钥，至少 32 位随机字符串
AUTH_SECRET=用下面命令生成后粘贴
```

生成 `AUTH_SECRET`：

```bat
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

可选（对接本机 LiteLLM 网关）：

```ini
LITELLM_BASE_URL=http://127.0.0.1:4000
LITELLM_MASTER_KEY=sk-你的litellm主密钥
HOSTNAME=0.0.0.0
PORT=3000
```

> 运行时网关地址读取优先级：`app_settings` 表里的 `litellm_base_url` → 环境变量 `LITELLM_BASE_URL` → 空。

`.env` 只在服务端读取，**不会进入前端 bundle**。请勿提交到 git（`.env` 已在 `.gitignore`）。

---

## 四、初始化数据库（建表）

表结构通过**幂等迁移**初始化，可重复执行：

```bat
pnpm install
pnpm run db:init
```

`db:init` 会执行 `migrations/*.sql` 创建基础业务表（models / skills / mcp / workflows 等）。
其余表（users、teams、audit_logs、agents、marketplace、工作流扩展列等）会在**首次启动 / 首次登录**时由应用内的 `ensureSchema()` 自动幂等补齐。

### 空库首次启动后，基础数据的实际情况（请如实了解）

| 数据 | 是否自动创建 | 触发时机 / 说明 |
| --- | --- | --- |
| 管理员账号 `admin@platform.local / Admin@2026` | **是** | 首次登录时由应用 `ensureAuthSchema()` 自动播种（同时建默认团队 `t-default`） |
| 默认团队 `t-default` | **是** | 同上，随管理员一起播种 |
| `app_settings`（系统设置行） | **是（惰性）** | 首次访问系统设置/网关配置相关接口时自动创建默认行 |
| 默认工作流 `wf-default` | **否** | 不在数据库自动播种；页面默认值里引用该 id。空库时工作流列表为空，属正常，可在画布自行新建 |
| 模型登记 `models` / 模型别名 `model_aliases` | **否** | 空库为空。可在「模型管理」页面新增，或由你外部灌入 SQL |

> 因此：**建表全自动；业务数据只自动保证「管理员账号 + 默认团队」**。模型、别名、默认工作流如需预置，请用你自己的 SQL 灌入或在界面新增。

---

## 五、构建与启动

### 方式 A：一键脚本（推荐）

双击或在 CMD 运行：

```bat
deploy\windows\start.bat
```

脚本会依次：检查 Node → 启用 pnpm → 首次自动 `pnpm install` → 检查 `.env` → `db:init` → 首次自动生产构建 → 启动服务。窗口保持打开，**关闭窗口即停止服务**。

### 方式 B：手动命令

```bat
pnpm install
pnpm run build:standalone
pnpm run start
```

启动成功后浏览器访问：

```
http://localhost:3000
```

默认管理员：`admin@platform.local` / `Admin@2026`（登录后请尽快改密）。

---

## 六、停止 / 重启

```bat
rem 停止（结束占用 3000 端口的进程；可传端口参数 stop.bat 8080）
deploy\windows\stop.bat

rem 重启
deploy\windows\restart.bat
```

最简单的方式：直接**关闭运行服务的那个 CMD 窗口**即可停止；再次运行 `start.bat` 即启动。

---

## 七、与本机 LiteLLM 网关对接

1. 确保网关在 `http://127.0.0.1:4000` 正常运行。
2. `.env` 设置 `LITELLM_BASE_URL` 与 `LITELLM_MASTER_KEY`，或登录后在「系统设置」里填写网关地址（写入 `app_settings`，优先级更高）。
3. 在「模型管理」新增模型（API Base 指向网关），在「成本监控」查看网关返回的花费数据。
   - 网关不可达时，成本监控会**离线优雅降级**（展示本地统计 + 数据源状态），不会白屏或 500。

---

## 八、生产命令说明（与 Coze 云端脚本的区别）

| 用途 | 命令 |
| --- | --- |
| 安装依赖 | `pnpm install` |
| 生产构建（独立部署包） | `pnpm run build:standalone` |
| 启动生产服务 | `pnpm run start`（读 `.env`，默认 `0.0.0.0:3000`） |
| 初始化数据库 | `pnpm run db:init` |
| Coze 云端旧启动（自托管一般不用） | `pnpm run start:legacy` |

- `build:standalone` 调用 `next build`（`next.config` 已设 `output: 'standalone'`），随后 `scripts/postbuild-standalone.mjs` 自动把 `.next/static` 与 `public` 复制进 `.next/standalone/`。
- `start` 由 `scripts/start-standalone.mjs` 启动 `.next/standalone/server.js`，启动前会强校验 `DATABASE_URL` 与 `AUTH_SECRET`（缺失 / 密钥不足 32 位直接中文报错退出）。
- 端口/地址由 `PORT` / `HOSTNAME` 环境变量控制，默认 `0.0.0.0:3000`。

### 能否只拷贝产物到另一台机器？

可以，但该机器仍需安装 Node 运行时。最小拷贝集合：

```
.next/standalone/        （已含精简 node_modules、server.js、.next/static、public）
.env                     （放到 standalone 的上一级或随启动器一起提供）
```

- 若**连同整个项目与启动器一起拷贝**：在目标机执行 `pnpm run start` 即可（无需再 install/build）。
- 若**只拷 `.next/standalone` 目录**：直接 `node server.js`，但需自行在环境中提供 `DATABASE_URL`、`AUTH_SECRET`、`PORT` 等变量（启动器的 `.env` 加载与校验不在其中）。

> 依赖中包含 `pg` 等原生纯 JS 包，standalone 已自动跟踪；一般无需在目标机再跑 `pnpm install`。如个别依赖在你的环境缺失，再在目标机执行一次 `pnpm install --prod` 兜底。

---

## 九、常见问题

**1) 双击 start.bat 闪退或提示找不到 Node**
确认已安装 Node 20+，新开 CMD 执行 `node -v` 有输出。建议在 CMD 里手动运行脚本以查看完整报错。

**2) 启动报「缺少 DATABASE_URL / AUTH_SECRET」**
根目录缺 `.env` 或没填。复制 `.env.example` 为 `.env` 并填好两项。

**3) `AUTH_SECRET 长度仅 N 位`**
密钥要求至少 32 位，用 `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` 重新生成。

**4) 数据库连接失败 / `ECONNREFUSED 127.0.0.1:5432`**
PostgreSQL 没启动、端口/账号/密码不对，或数据库未创建。确认服务在运行、`agent_platform` 已建、连接串带 `sslmode=disable`。

**5) 端口 3000 被占用**
修改 `.env` 的 `PORT=其他端口`，或先用 `deploy\windows\stop.bat 3000` 释放。

**6) 模型/成本页无数据**
空库默认没有模型登记，需在「模型管理」新增；网关未启动时成本监控进入离线降级属正常。

**7) pnpm 启用失败**
手动安装：`npm install -g pnpm`，再重跑脚本。

---

## 十、备份与升级

### 备份
- **数据全在 PostgreSQL**，定期用 `pg_dump` 备份即可：

```bat
pg_dump -U postgres -Fc agent_platform > agent_platform_backup.dump
```

- 配置备份：保存好根目录 `.env`（尤其是 `DATABASE_URL`、`AUTH_SECRET`）。
- 程序本身无状态，`.env` 与数据库备份到位即可完整恢复。

### 恢复

```bat
pg_restore -U postgres -d agent_platform --clean agent_platform_backup.dump
```

### 升级
1. 备份数据库（强烈建议）。
2. 获取/覆盖最新代码。
3. `pnpm install`
4. `pnpm run db:init`（幂等，补齐新增表/列；历史表结构变更也由应用 `ensureSchema()` 在启动时幂等 ALTER）
5. `pnpm run build:standalone`
6. `deploy\windows\restart.bat`

> 所有建表/迁移均为幂等设计，重复执行不会清空或破坏既有数据。
