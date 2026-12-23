# Stops only the Agents Town server (port 3000). LM Studio and loaded models stay untouched.
$conn = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue
if ($conn) {
  $conn | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
  Write-Host 'Town server stopped. Progress is saved in data\town.sqlite.'
} else {
  Write-Host 'Town server is not running.'
}
