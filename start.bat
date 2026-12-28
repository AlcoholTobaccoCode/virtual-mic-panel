@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" -Open %*
if errorlevel 1 (
  echo.
  echo [virtual-mic-panel] 启动遇到问题，请按上方提示安装缺失组件后重试。
  pause
)
