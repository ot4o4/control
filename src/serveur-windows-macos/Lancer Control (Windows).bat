@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Control
set PY=python
where py >nul 2>nul && set PY=py -3
if not exist .venv\Scripts\python.exe (
  echo Premiere installation de Control...
  %PY% -m venv .venv
  if errorlevel 1 (
    echo.
    echo Python 3 est introuvable. Installe-le depuis https://www.python.org/downloads/
    echo en cochant "Add python.exe to PATH", puis relance ce fichier.
    pause
    exit /b 1
  )
  .venv\Scripts\python -m pip install -q --upgrade pip
  .venv\Scripts\python -m pip install -q -r requirements.txt
  if errorlevel 1 ( pause & exit /b 1 )
)
.venv\Scripts\python control_server.py
pause
