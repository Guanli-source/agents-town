# Stops the Agents Town server (port 3000), unloads LM Studio models, stops the API server,
# and closes LM Studio / llama-server processes to free VRAM and RAM.
$ErrorActionPreference = 'Continue'

# 1. Stop Agents Town server (port 3000)
$conn = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
if ($conn) {
  $conn | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Write-Host 'Town server stopped. Progress is saved in data\town.sqlite.'
} else {
  Write-Host 'Town server is not running.'
}

# 2. Unload models & stop LM Studio API server (port 1234)
$lms = "$env:LOCALAPPDATA\Programs\LM Studio\resources\app\.webpack\lms.exe"
if (Test-Path $lms) {
  & $lms unload --all 2>&1 | Out-Null
  & $lms server stop 2>&1 | Out-Null
  Write-Host 'LM Studio models unloaded and API server stopped.'
}

# 3. Stop any remaining llama-server / LM Studio processes
$llmProcs = Get-Process -Name 'llama-server', 'LM Studio' -ErrorAction SilentlyContinue
if ($llmProcs) {
  $llmProcs | Stop-Process -Force -ErrorAction SilentlyContinue
  Write-Host 'LM Studio and llama-server processes stopped.'
} else {
  Write-Host 'LM Studio / llama-server is not running.'
}
