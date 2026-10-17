@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title 智能体归一管理平台 - 自托管服务

rem ============================================================================
rem 智能体归一管理平台 Windows 一键启动脚本
rem   1) 检查 Node.js
rem   2) 首次运行自动安装依赖（pnpm）
rem   3) 首次运行自动生产构建
rem   4) 初始化数据库（幂等，可重复执行）
rem   5) 读取 .env 并启动服务
rem 双击本文件即可运行；关闭本窗口即停止服务。
rem ============================================================================

cd /d "%~dp0\..\.."

echo ============================================================
echo            智能体归一管理平台 - Windows 自托管
echo ============================================================
echo.

rem ---------- 1) 检查 Node.js ----------
where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js。
  echo 请先安装 Node.js 20 或以上版本： https://nodejs.org/
  echo 安装后重新运行本脚本。
  echo.
  pause
  exit /b 1
)
for /f "delims=" %%v in ('node -v') do set NODE_VER=%%v
echo [1/5] Node.js 版本：%NODE_VER%

rem ---------- 2) 启用 pnpm（本项目仅支持 pnpm，经 corepack 提供） ----------
where pnpm >nul 2>nul
if errorlevel 1 (
  echo [2/5] 未检测到 pnpm，正在通过 corepack 启用...
  call corepack enable
  call corepack prepare pnpm@10.30.2 --activate
)
where pnpm >nul 2>nul
if errorlevel 1 (
  echo [错误] pnpm 启用失败。请手动执行：npm install -g pnpm
  pause
  exit /b 1
)
echo [2/5] 包管理器 pnpm 就绪。

rem ---------- 3) 安装依赖（首次或 node_modules 缺失时） ----------
if not exist "node_modules" (
  echo [3/5] 首次运行，安装依赖（pnpm install），请耐心等待...
  call pnpm install
  if errorlevel 1 (
    echo [错误] 依赖安装失败，请检查网络后重试。
    pause
    exit /b 1
  )
) else (
  echo [3/5] 依赖已存在，跳过安装。
)

rem ---------- 4) 检查 .env ----------
if not exist ".env" (
  echo.
  echo [提示] 未找到 .env，正在根据 .env.example 创建...
  copy ".env.example" ".env" >nul
  echo [重要] 已生成 .env，请用记事本打开并填写以下两项后重新运行本脚本：
  echo        - DATABASE_URL （本机 PostgreSQL 连接串）
  echo        - AUTH_SECRET  （至少 32 位随机字符串）
  echo.
  echo 生成 AUTH_SECRET 可执行：
  echo   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  echo.
  notepad ".env"
  pause
  exit /b 1
)
echo [4/5] 已找到 .env。

rem ---------- 5) 初始化数据库（幂等） ----------
echo [5/5] 初始化/校验数据库结构（幂等）...
call pnpm run db:init
if errorlevel 1 (
  echo [错误] 数据库初始化失败，请确认 PostgreSQL 已启动且 DATABASE_URL 正确。
  pause
  exit /b 1
)

rem ---------- 6) 生产构建（仅在产物缺失时） ----------
if not exist ".next\standalone\server.js" (
  echo.
  echo [构建] 未检测到生产产物，开始生产构建（仅首次需要，较慢）...
  call pnpm run build:standalone
  if errorlevel 1 (
    echo [错误] 生产构建失败，请查看上方日志。
    pause
    exit /b 1
  )
) else (
  echo [构建] 已存在生产产物，跳过构建。如需强制重建请执行 pnpm run build:standalone
)

echo.
echo ============================================================
echo  启动中... 启动成功后用浏览器访问：
echo      http://localhost:3000
echo  默认管理员账号：admin@platform.local / Admin@2026
echo  （如改过端口，以 .env 中 PORT 为准）
echo  关闭本窗口即可停止服务。
echo ============================================================
echo.

call pnpm run start
pause
