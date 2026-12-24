<#
.SYNOPSIS
  Starts Orca Difflin for a project folder in this window.

.DESCRIPTION
  Entry point: launcher.bat (double-click it, or drop a project folder on it).
  1. Checks Node.js 22+ and git.
  2. Installs dependencies and rebuilds Orca Difflin when the sources are newer than the build.
  3. Picks the project: the folder given, the last one used, a folder picker or a typed path.
  4. Creates orca-difflin.json if the project has none (asks Orca or Difflin).
  5. Runs "od serve --open", so this window is the running team: Ctrl+C stops it. If the project's
     daemon is already running, it only reopens the browser.
  Assumptions: Windows PowerShell 5.1 or later. Keep this file ASCII, because 5.1 reads files without a
  BOM as ANSI. The last project is remembered in %LOCALAPPDATA%\OrcaDifflin\last-project.txt.

.PARAMETER ProjectPath
  Optional project folder. Without it the launcher shows a short menu.
#>
param([string]$ProjectPath)

$ErrorActionPreference = 'Stop'
$AppRoot = Split-Path -Parent $PSScriptRoot
$OdJs = Join-Path $AppRoot 'dist\src\cli\od.js'
$WebJs = Join-Path $AppRoot 'web\dist\app.js'
$LastFile = Join-Path $env:LOCALAPPDATA 'OrcaDifflin\last-project.txt'
$ConfigName = 'orca-difflin.json'
$Host.UI.RawUI.WindowTitle = 'Orca Difflin'

function Write-Step([string]$Text) {
  Write-Host "  $Text" -ForegroundColor DarkGray
}

function Write-Warn([string]$Text) {
  Write-Host "  $Text" -ForegroundColor Yellow
}

<# Shows the error, waits so the window does not vanish before it is read, then ends the script. #>
function Stop-WithError([string]$Text) {
  Write-Host ''
  Write-Host "  $Text" -ForegroundColor Red
  Write-Host ''
  [void](Read-Host '  Press Enter to close')
  exit 1
}

<# Runs od.js in the current folder. Its output goes straight to the window; the exit code is left in $LASTEXITCODE. #>
function Invoke-Od([string[]]$Arguments) {
  & node $OdJs @Arguments | Out-Host
}

<#
  Runs a native command with all its output discarded and returns $true when it exits with 0.
  Windows PowerShell 5.1 turns redirected stderr into error records, which 'Stop' would make fatal,
  so the preference is relaxed for this call only.
#>
function Test-Command([string]$Program, [string[]]$Arguments) {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { & $Program @Arguments 2>&1 | Out-Null } finally { $ErrorActionPreference = $saved }
  return ($LASTEXITCODE -eq 0)
}

<# Fails early with an install hint when Node.js is missing or too old; warns when git is missing. #>
function Assert-Tools {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Stop-WithError 'Node.js 22 or newer is needed. Install it from https://nodejs.org, then run this again.'
  }
  # No quotes in the expression: Windows PowerShell 5.1 mangles embedded quotes in native arguments.
  $version = (& node -p process.versions.node).Trim()
  if ([int]($version.Split('.')[0]) -lt 22) {
    Stop-WithError "Node.js $version is too old. Orca Difflin needs Node.js 22 or newer (https://nodejs.org)."
  }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Warn 'git was not found. Orca mode needs git to give each task its own copy of the code.'
  }
}

<# Installs dependencies on first run and rebuilds when any TypeScript source is newer than the build output. #>
function Update-Build {
  Push-Location -LiteralPath $AppRoot
  try {
    if (-not (Test-Path -LiteralPath (Join-Path $AppRoot 'node_modules'))) {
      Write-Step 'First run: installing dependencies (npm ci)...'
      & npm.cmd ci
      if ($LASTEXITCODE -ne 0) { Stop-WithError 'npm ci failed. See the messages above.' }
    }
    $needBuild = -not ((Test-Path -LiteralPath $OdJs) -and (Test-Path -LiteralPath $WebJs))
    if (-not $needBuild) {
      $built = @((Get-Item -LiteralPath $OdJs).LastWriteTime, (Get-Item -LiteralPath $WebJs).LastWriteTime) | Sort-Object | Select-Object -First 1
      $newest = Get-ChildItem -LiteralPath (Join-Path $AppRoot 'src'), (Join-Path $AppRoot 'web\src') -Recurse -File -Filter '*.ts' |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
      $needBuild = $newest -and $newest.LastWriteTime -gt $built
    }
    if ($needBuild) {
      Write-Step 'Building Orca Difflin (npm run build)...'
      & npm.cmd run build
      if ($LASTEXITCODE -ne 0) { Stop-WithError 'The build failed. See the messages above.' }
    }
  }
  finally {
    Pop-Location
  }
}

<# Opens the Windows folder picker and returns the chosen folder, or $null when cancelled. #>
function Select-FolderDialog([string]$Start) {
  Add-Type -AssemblyName System.Windows.Forms
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = 'Choose the project the agents will work on'
  $dialog.ShowNewFolderButton = $false
  if ($Start -and (Test-Path -LiteralPath $Start)) { $dialog.SelectedPath = $Start }
  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { return $dialog.SelectedPath }
  return $null
}

<# Returns the remembered project folder if it still exists. #>
function Get-LastProject {
  if (Test-Path -LiteralPath $LastFile) {
    $saved = (Get-Content -LiteralPath $LastFile -Raw -Encoding UTF8).Trim()
    if ($saved -and (Test-Path -LiteralPath $saved -PathType Container)) { return $saved }
  }
  return $null
}

<# Runs one od query in the last project (or here, when there is none) and waits for Enter so it can be read. #>
function Show-Od([string]$Command, [string]$Last) {
  Write-Host ''
  if ($Last) { Push-Location -LiteralPath $Last } else { Push-Location -LiteralPath $AppRoot }
  try { Invoke-Od @($Command) } finally { Pop-Location }
  Write-Host ''
  [void](Read-Host '  Press Enter')
}

<# Shows the menu until the user picks a project folder; returns its full path. Q quits. #>
function Select-Project {
  while ($true) {
    $last = Get-LastProject
    Clear-Host
    Write-Host ''
    Write-Host '  Orca Difflin' -ForegroundColor White
    Write-Host ''
    if ($last) {
      Write-Host "  Last project: $last" -ForegroundColor Cyan
      Write-Host ''
      Write-Host '   Enter  Start in the last project'
    }
    Write-Host '   B      Browse for a project folder'
    Write-Host '   P      Type or paste a folder path'
    Write-Host '   D      Check which agent CLIs are installed'
    Write-Host '   S      Show agent sessions already open on this PC (VS Code, terminals, Auto-Harness)'
    Write-Host '   Q      Quit'
    Write-Host ''
    $choice = (Read-Host '  Choose').Trim().ToLower()
    switch ($choice) {
      '' { if ($last) { return $last } }
      'b' {
        $picked = Select-FolderDialog $last
        if ($picked) { return $picked }
      }
      'p' {
        $typed = (Read-Host '  Folder').Trim().Trim('"')
        if ($typed -and (Test-Path -LiteralPath $typed -PathType Container)) { return (Resolve-Path -LiteralPath $typed).ProviderPath }
        Write-Warn "Not a folder: $typed"
        [void](Read-Host '  Press Enter')
      }
      'd' { Show-Od 'doctor' $last }
      's' {
        Write-Host ''
        Write-Step 'Looking for sessions. To continue one here, start a project and pick it under "Elsewhere on this PC".'
        Show-Od 'external' $last
      }
      'q' { exit 0 }
    }
  }
}

<# Warns (without stopping) when the project is not a git repository with at least one commit. #>
function Test-GitProject([string]$Folder) {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { return }
  if (-not (Test-Command 'git' @('-C', $Folder, 'rev-parse', '--verify', '--quiet', 'HEAD'))) {
    Write-Warn 'This folder is not a git repository with a commit yet. Orca mode needs one for its worktrees;'
    Write-Warn 'run "git init" and make a first commit, or use Difflin mode.'
    Write-Host ''
  }
}

<# Creates orca-difflin.json after asking for the mode, unless the project already has one. #>
function Initialize-Project([string]$Folder) {
  if (Test-Path -LiteralPath (Join-Path $Folder $ConfigName)) { return }
  Write-Host ''
  Write-Host "  This project has no $ConfigName yet. Which mode should it start in?"
  Write-Host '   Enter / O  Orca: one worker per task, each in its own copy of the code'
  Write-Host '   D          Difflin: a standing team in your project folder, led by a manager'
  $mode = if ((Read-Host '  Choose').Trim().ToLower() -eq 'd') { 'difflin' } else { 'orca' }
  Invoke-Od @('init', '--mode', $mode)
  if ($LASTEXITCODE -ne 0) { Stop-WithError "Could not create $ConfigName." }
}

# --- main ---
Write-Host ''
Assert-Tools
Update-Build

if ($ProjectPath) {
  $ProjectPath = $ProjectPath.Trim().Trim('"')
  if (-not (Test-Path -LiteralPath $ProjectPath -PathType Container)) { Stop-WithError "Not a folder: $ProjectPath" }
  $project = (Resolve-Path -LiteralPath $ProjectPath).ProviderPath
}
else {
  $project = Select-Project
}

New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LastFile) | Out-Null
# WriteAllText writes UTF-8 without a BOM; Set-Content -Encoding UTF8 in 5.1 would add one.
[System.IO.File]::WriteAllText($LastFile, $project)
Set-Location -LiteralPath $project
$Host.UI.RawUI.WindowTitle = "Orca Difflin - $(Split-Path -Leaf $project)"
Clear-Host
Write-Host ''
Write-Host "  Project: $project" -ForegroundColor Cyan
Write-Host ''
Test-GitProject $project
Initialize-Project $project

# A daemon already serving this project: reopen the browser instead of failing with "already running".
if (Test-Command 'node' @($OdJs, 'status')) {
  Write-Step 'Orca Difflin is already running for this project in another window. Opening the browser.'
  Invoke-Od @('open')
  Write-Host ''
  [void](Read-Host '  Press Enter to close this window (the team keeps running)')
  exit 0
}

$serveArgs = @('serve', '--open')
while ($true) {
  Write-Step 'Leave this window open while you work. Press Ctrl+C here to stop all agents.'
  Write-Host ''
  Invoke-Od $serveArgs
  if ($LASTEXITCODE -eq 0) { exit 0 }
  Write-Host ''
  Write-Warn 'Orca Difflin stopped with an error (see above).'
  Write-Host '   F      Try again on any free port (if the port was busy)'
  Write-Host '   Enter  Close'
  if ((Read-Host '  Choose').Trim().ToLower() -ne 'f') { exit 1 }
  $serveArgs = @('serve', '--open', '--port', '0')
}
