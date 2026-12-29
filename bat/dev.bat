@echo off
set "WEBVIEW2_USER_DATA_FOLDER=%~dp0..\.dev-webview"
cd /d "%~dp0.."
start cmd /k "npm run tauri dev"