@echo off
rem Orca Difflin launcher. Double-click it, or drop a project folder on it.
rem It opens its own window (scripts\launcher.ps1) that builds Orca Difflin when needed, lets you pick
rem the project and runs "od serve --open". That window is the running team: press Ctrl+C in it to stop.
rem "start" gives that window its own console, so Ctrl+C never asks "Terminate batch job (Y/N)?".
start "Orca Difflin" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launcher.ps1" %*
