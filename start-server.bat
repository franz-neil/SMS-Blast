@echo off
cd /d "%~dp0"
echo Starting SMS Blast on http://localhost:3000 ...
start "" http://localhost:3000
node --disable-warning=ExperimentalWarning server.js
pause
