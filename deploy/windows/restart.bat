@echo off
chcp 65001 >nul
rem 重启服务：先停止端口（默认3000），再启动。用法：restart.bat [端口]
call "%~dp0stop.bat" %~1 <nul
echo.
call "%~dp0start.bat"
