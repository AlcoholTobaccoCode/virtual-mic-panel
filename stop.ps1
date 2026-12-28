$ErrorActionPreference = "SilentlyContinue"
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Port = if ($env:PORT) { [int]$env:PORT } else { 19876 }
$PidFile = Join-Path $Dir "panel.pid"

if (Test-Path $PidFile) {
    $SavedPid = (Get-Content $PidFile | Out-String).Trim()
    if ($SavedPid -match "^\d+$") {
        Stop-Process -Id ([int]$SavedPid) -Force
        Write-Host "[virtual-mic-panel] Stopped PID $SavedPid" -ForegroundColor Cyan
    }
    Remove-Item $PidFile -Force
}

$Listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($conn in $Listeners) {
    if ($conn.OwningProcess -gt 0) {
        Stop-Process -Id $conn.OwningProcess -Force
        Write-Host "[virtual-mic-panel] Freed port $Port (PID $($conn.OwningProcess))" -ForegroundColor Cyan
    }
}
