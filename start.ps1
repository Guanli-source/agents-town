# Agents Town one-click launcher (independent of any IDE/agent process)
# NOTE: do not use ErrorActionPreference=Stop: lms writes normal status text to stderr.
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $root
New-Item -ItemType Directory -Force -Path "$root\data" | Out-Null

$lmsDir = "$env:LOCALAPPDATA\Programs\LM Studio"
$lms = "$lmsDir\resources\app\.webpack\lms.exe"
$app = "$lmsDir\LM Studio.exe"

function Test-Port($port) {
  return [bool](Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue)
}

function Wait-Port($port, $seconds) {
  for ($i = 0; $i -lt $seconds; $i++) {
    if (Test-Port $port) { return $true }
    Start-Sleep -Seconds 1
  }
  return $false
}

# 1. LM Studio app (output redirected so it does not flood this console)
if (-not (Get-Process -Name 'LM Studio' -ErrorAction SilentlyContinue)) {
  Write-Host '[1/3] Starting LM Studio...'
  Start-Process -FilePath $app -WindowStyle Minimized `
    -RedirectStandardOutput "$root\data\lmstudio.log" `
    -RedirectStandardError "$root\data\lmstudio.err.log"
  Start-Sleep -Seconds 10
} else {
  Write-Host '[1/3] LM Studio already running.'
}

if (-not (Test-Port 1234)) {
  & $lms server start --port 1234 2>&1 | Out-Null
}
if (-not (Wait-Port 1234 30)) {
  Write-Host 'ERROR: LM Studio API server did not come up on port 1234.'
  exit 1
}

# 2. Load models only if they are not already in VRAM
Write-Host '[2/3] Checking models...'
$loaded = (& $lms ps 2>&1 | Out-String)
if ($loaded -notmatch 'qwen/qwen3-4b') {
  Write-Host '      Loading qwen/qwen3-4b ...'
  & $lms load 'qwen/qwen3-4b' --gpu max --context-length 4096 --yes 2>&1 | Out-Null
}
if ($loaded -notmatch 'nomic-embed-text') {
  Write-Host '      Loading nomic-embed-text-v1.5 ...'
  & $lms load 'text-embedding-nomic-embed-text-v1.5' --gpu max --yes 2>&1 | Out-Null
}
$loaded = (& $lms ps 2>&1 | Out-String)
if ($loaded -notmatch 'qwen/qwen3-4b') {
  Write-Host 'ERROR: qwen/qwen3-4b failed to load. Run "lms ps" to inspect.'
  exit 1
}
Write-Host '      Models ready.'

# 3. Town server as a detached hidden process
if (Test-Port 3000) {
  Write-Host '[3/3] Town server already running: http://localhost:3000'
} else {
  Write-Host '[3/3] Starting town server...'
  npm run build:client 2>&1 | Out-Null
  Start-Process -FilePath 'npx.cmd' -ArgumentList 'tsx', 'src/server/index.ts' `
    -WorkingDirectory $root -WindowStyle Hidden `
    -RedirectStandardOutput "$root\data\server.log" `
    -RedirectStandardError "$root\data\server.err.log"
  if (Wait-Port 3000 20) {
    Write-Host 'Town server started: http://localhost:3000  (log: data\server.log)'
  } else {
    Write-Host 'ERROR: town server did not start. See data\server.err.log'
    exit 1
  }
}
