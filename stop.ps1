$ErrorActionPreference = "SilentlyContinue"
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Port = if ($env:PORT) { [int]$env:PORT } else { 19876 }
$PidFile = Join-Path $Dir "panel.pid"

function Test-IsVirtualMicProcess([int]$TargetPid) {
    if ($TargetPid -le 0) { return $false }
    try {
        $Cim = Get-CimInstance Win32_Process -Filter "ProcessId = $TargetPid" -ErrorAction SilentlyContinue
        if ($Cim) {
            $Name = [string]$Cim.Name
            $Cmd = [string]$Cim.CommandLine
            if ($Name -match "^(VirtualMic|vmic-server)(\.exe)?$") { return $true }
            if ($Name -match "^bun(\.exe)?$" -and $Cmd -match "server\.ts|virtual-mic") { return $true }
            return $false
        }
    } catch {}
    $Proc = Get-Process -Id $TargetPid -ErrorAction SilentlyContinue
    if ($Proc -and $Proc.ProcessName -match "^(bun|VirtualMic|vmic-server)$") { return $true }
    return $false
}

if (Test-Path $PidFile) {
    $SavedPid = (Get-Content $PidFile | Out-String).Trim()
    if ($SavedPid -match "^\d+$" -and (Test-IsVirtualMicProcess ([int]$SavedPid))) {
        Stop-Process -Id ([int]$SavedPid) -Force
        Write-Host "[virtual-mic-panel] Stopped PID $SavedPid" -ForegroundColor Cyan
    }
    Remove-Item $PidFile -Force
}

$Listeners = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
foreach ($conn in $Listeners) {
    if ($conn.OwningProcess -gt 0 -and (Test-IsVirtualMicProcess ([int]$conn.OwningProcess))) {
        Stop-Process -Id $conn.OwningProcess -Force
        Write-Host "[virtual-mic-panel] Freed port $Port (PID $($conn.OwningProcess))" -ForegroundColor Cyan
    }
}
