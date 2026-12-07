@echo off
setlocal
cd /d "%~dp0"
where pyw >nul 2>nul
if %errorlevel%==0 (
  start "" pyw -3 "%~dp0doom_server_gui.py"
  exit /b
)
where pythonw >nul 2>nul
if %errorlevel%==0 (
  start "" pythonw "%~dp0doom_server_gui.py"
  exit /b
)
where py >nul 2>nul
if %errorlevel%==0 (
  start "" py -3 "%~dp0doom_server_gui.py"
  exit /b
)
where python >nul 2>nul
if %errorlevel%==0 (
  start "" python "%~dp0doom_server_gui.py"
  exit /b
)
echo Python was not found. Install Python 3 to use the DoomSeek GUI.
pause
