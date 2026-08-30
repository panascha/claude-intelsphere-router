@echo off
REM One-click setup + launch. install-cli registers the `claude-is` command in
REM your PowerShell profile (idempotent); claude-is.ps1 then self-updates,
REM installs prerequisites + deps, prompts for the key on first run, starts the
REM router, and launches Claude Code. pause keeps a failure on screen when this
REM is double-clicked from Explorer.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\install-cli.ps1"
if errorlevel 1 pause
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\claude-is.ps1" %*
if errorlevel 1 pause
