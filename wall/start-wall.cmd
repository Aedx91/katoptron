@echo off
rem Starts the Katoptron Device Wall (http://127.0.0.1:4791) minimized and opens it in Chrome.
rem A .cmd cannot start a console-less process, so the server runs in a minimized console window.
cd /d "%~dp0"
start "Katoptron Wall" /min node server.mjs
timeout /t 2 /nobreak >nul
start "" chrome.exe "http://127.0.0.1:4791"
