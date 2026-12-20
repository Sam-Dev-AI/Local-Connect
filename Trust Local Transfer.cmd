@echo off
"%~dp0apps\server\.venv\Scripts\python.exe" "%~dp0apps\windows-host\host.py" --trust-certificate
pause
