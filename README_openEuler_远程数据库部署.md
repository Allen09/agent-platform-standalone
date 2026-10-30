# 智能体归一平台 · openEuler 部署（远程数据库）

部署拓扑：

```
┌─────────────────────────┐        ┌──────────────────────────────┐
│  数据库服务器（远程）    │        │  应用服务器（openEuler）      │
│  PostgreSQL :5432       │◄──────►│  平台 Web      0.0.0.0:3000  │
│  agent_platform         │  TCP   │  （直连 LLM 厂商，无网关）    │
└─────────────────────────┘        └──────────────────────────────┘
```

- 平台访问：`http://<应用服务器IP>:3000`
- 平台 → 数据库：远程 TCP `<数据库IP>:5432`
- 平台 → LLM 厂商：按 `models` 表中每个模型的 `api_base` + `api_key` 直连（`LLM_MODE=auto`），**不经过 LiteLLM 网关**

默认登录账号：管理员 `admin@platform.local` / `Admin@2026`（首次登录后请改密）。

---

## 一、远程数据库服务器准备（只做一次）

### 1. 监听地址与访问控制

`postgresql.conf`：
```conf
listen_addresses = '*'            # 或明确写应用服务器IP
```
`pg_hba.conf`（放行应用服务器来源，生产建议限定其 IP）：
```text
# 若用密码 + SSL
hostssl all all <应用服务器IP>/32 scram-sha-256
# 完全可信内网、不用 SSL 时才用
host    all all 0.0.0.0/0 scram-sha-256
```
改完重启：`sudo systemctl restart postgresql`。

### 2. 放通 5432

数据库服务器防火墙/云安全组只对**应用服务器 IP** 放行 5432，不要对全网开放。

### 3. 准备一个管理员口令

记录一个超级用户（如 `postgres`）密码，供 `1_init_database.sh` 一次性建库使用。运行期账号会由脚本自动创建（也可直接用 postgres）。

> 本包不需要在数据库服务器上安装平台任何文件，只要求能从应用服务器 TCP 连到 5432。

---

## 二、应用服务器（openEuler）环境准备

```bash
# PostgreSQL 客户端（用于建库导表）+ openssl
sudo dnf install -y postgresql openssl

# Node.js 20+：openEuler 仓库自带 Node 通常偏旧，推荐用 nvm
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
source ~/.bashrc
nvm install 20 && nvm alias default 20
node -v        # v20+

# 构建需要（缺构建工具时安装）
sudo dnf groupinstall -y "Development Tools" || sudo dnf install -y gcc-c++ make
```

x86 与鲲鹏（aarch64）均可。

---

## 三、部署步骤

### 步骤 0：解压、授权

```bash
tar -xzf 智能体归一平台_openEuler_远程数据库.tar.gz
cd AgentPlatform_openEuler_RemoteDB
chmod +x *.sh systemd/*.sh
```

### 步骤 1：填写统一配置 deploy.conf

```bash
cp deploy.conf.example deploy.conf
vi deploy.conf
```

关键项：
- `DB_HOST / DB_PORT`：远程数据库地址；
- `DB_ADMIN_USER`：建库用的超级用户（如 `postgres`），`DB_ADMIN_PASSWORD` 留空则运行时隐式输入；
- `DB_APP_USER`：运行期账号，默认 `agent_app`；`DB_APP_PASSWORD` 留空会自动生成随机密码并写入 `.env`；
- `DB_SSLMODE`：链路非完全可信用 `require`，纯可信内网可改 `disable`；
- `PLATFORM_HOST/PORT` 默认 `0.0.0.0:3000`。

### 步骤 2：初始化远程数据库并生成 .env

```bash
./1_init_database.sh
```

脚本一次性完成：连通性自检 → 创建运行期角色 → 创建 `agent_platform` 库 → 按序执行 `app/migrations/*.sql`（建表 + 默认团队/管理员种子数据）→ 渲染根 `.env` 与 `app/.env`（自动 URL 编码密码里的特殊字符，并写入 `LLM_MODE=auto`）。幂等，可重复执行，不会清数据。

> `app/migrations/*.sql` 是平台 schema 的**唯一来源**；应用运行期只做只读存在性校验（`assertTablesExist`），不再执行任何 DDL。因此 `1_init_database.sh` 必须在平台首次启动前跑完。

> 自建角色若在数据库服务器缺少建库权限，可把 `DB_APP_USER` 直接设为 `postgres`；或由 DBA 预先 `CREATE DATABASE` 并授权后再跑脚本。

### 步骤 3：启动平台

```bash
./2_start_platform.sh
```

首次自动 `pnpm install` 与 `build:standalone`（几分钟，仅一次），随后监听 `0.0.0.0:3000`。
访问 `http://<应用服务器IP>:3000`。

### 步骤 4：在平台内配置模型供应商 Key

平台直连模式下，模型连接信息存放在数据库 `models` 表中，通过 Web 界面管理：

1. 用管理员账号登录；
2. 进入「模型管理」页；
3. 对每个启用的模型填写 `api_base` 与 `api_key`（如 DeepSeek 填 `https://api.deepseek.com` + 你的 Key）并保存；
4. 点「测试连接」确认连通。

> 种子数据里预置了若干模型登记，但 `api_key` 均为占位符，**必须替换为真实 Key 后才能调用**。

---

## 四、应用服务器防火墙（firewalld）

只放行 3000。`2_start_platform.sh` 不会自动操作防火墙，请手动执行：

```bash
sudo firewall-cmd --permanent --add-port=3000/tcp
sudo firewall-cmd --reload
# 云主机还要在控制台安全组放行入站 3000
```

SELinux 默认不影响普通高端口（3000）的出站连接与监听；如启用了强制策略且被拦截，再按 `ausearch -m AVC` 结果处理。

---

## 五、停止 / 重启

- 前台：对应窗口 `Ctrl+C`；或 `./3_stop_services.sh`（按端口停 3000，不影响远程数据库）。

### 可选：systemd 开机自启

先按步骤 3 成功跑一次（安装依赖并构建），再：

```bash
sudo ./systemd/install_systemd.sh
```

安装脚本会自动解析 node 的**绝对路径**（nvm 装的 node 不在 systemd 默认 PATH，这是常见坑），并以当前 sudo 用户安装 `agent-platform.service`。

```bash
systemctl status agent-platform
journalctl -u agent-platform -f
```

卸载：`sudo ./systemd/uninstall_systemd.sh`（只删服务，不动数据）。

---

## 六、备份（在能连到远程库的机器上执行）

```bash
pg_dump -h <DB_HOST> -U <DB_APP_USER> -Fc agent_platform > agent_platform_$(date +%F).dump
```

恢复用 `pg_restore -h <DB_HOST> -U <DB_APP_USER> -d agent_platform -c <file>.dump`。

---

## 七、常见问题

**1. 连不上远程库（could not connect / timeout）**
查：数据库安全组对应用服务器放行 5432、`listen_addresses`、`pg_hba.conf` 来源 IP、`DB_SSLMODE` 与 pg_hba 的 `host/hostssl` 是否匹配。

**2. password authentication failed**
确认 `deploy.conf` 的管理员口令正确；自建运行期角色时确认其有 LOGIN 与建库权限，或直接用 `postgres` 作为 `DB_APP_USER`。

**3. 对话报「网关地址未配置」或「网关 Master Key 未配置」**
说明 `.env` 中缺少 `LLM_MODE=auto` 或被改成了 `gateway`。重跑 `./1_init_database.sh` 重新渲染 `.env`，确认其中有 `LLM_MODE=auto`，然后重启平台。

**4. 模型调用失败 / 报鉴权错误**
在「模型管理」页确认该模型的 `api_base` 与 `api_key` 已正确填写并保存；点「测试连接」校验。直连模式下平台按模型配置直接请求厂商，不再经过网关。

**5. systemd 起不来（node: command not found）**
本包安装脚本已把 node 写成绝对路径；若你手工改过 unit，请用 `which node`（nvm 下形如 `~/.nvm/versions/node/v20.x/bin/node`）填入 `ExecStart`。

**6. 改了配置不生效**
改 `deploy.conf` 后重跑 `./1_init_database.sh` 会重新渲染 `.env`，再重启服务；systemd 用 `sudo systemctl restart agent-platform`。

**7. pip / pnpm 安装慢**
pnpm 镜像已在源码 `.npmrc` 配置。
