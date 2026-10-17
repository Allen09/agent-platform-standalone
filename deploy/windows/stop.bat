@echo off
chcp 65001 >nul
title 停止智能体归一管理平台

rem ============================================================================
rem 停止本机自托管服务：结束占用 PORT（默认 3000）的 node 进程。
rem 用法：直接双击；或 stop.bat 8080 指定端口。
rem ============================================================================

set "PORT=%~1"
if "%PORT%"=="" set "PORT=3000"

echo 正在查找并停止监听端口 %PORT% 的服务...

set "FOUND=0"
for /f "tokens=5" %%p in ('netstat -ano ^| findstr /r /c:":%PORT% .*LISTENING"') do (
  echo 终止进程 PID=%%p
  taskkill /F /PID %%p >nul 2>nul
  set "FOUND=1"
)

if "%FOUND%"=="0" (
  echo 未发现监听端口 %PORT% 的服务（可能未启动）。
) else (
  echo 已停止端口 %PORT% 上的服务。
)

echo.
pause
