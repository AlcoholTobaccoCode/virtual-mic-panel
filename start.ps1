param(
    [switch]$Foreground,
    [switch]$Open,
    [switch]$Lan
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Port = if ($env:PORT) { $env:PORT } else { "19876" }
$env:PORT = $Port

$LocalBinDir = Join-Path $Dir "bin"
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }

# Prepend priority binary directories to the VERY FRONT of PATH (overrides stale npm\bun.ps1 shims)
$PriorityPaths = @(
    $LocalBinDir,
    (Join-Path $UserHome ".bun\bin"),
    "$env:LOCALAPPDATA\Microsoft\WinGet\Links",
    (Join-Path $UserHome "scoop\shims"),
    "C:\ProgramData\chocolatey\bin"
)
$WingetPkgRoot = "$env:LOCALAPPDATA\Microsoft\WinGet\Packages"
if (Test-Path $WingetPkgRoot) {
    $FfBins = Get-ChildItem -Path $WingetPkgRoot -Filter "ffmpeg.exe" -Recurse -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty DirectoryName -Unique
    if ($FfBins) { $PriorityPaths += $FfBins }
}

$PrependList = @()
foreach ($p in $PriorityPaths) {
    if ($p -and (Test-Path $p)) {
        $PrependList += $p
    }
}
if ($PrependList.Count -gt 0) {
    $env:PATH = ($PrependList -join ";") + ";" + $env:PATH
}

$Bin = Join-Path $Dir "audio-out.exe"
$Src = Join-Path $Dir "audio-out-win.cs"
$PidFile = Join-Path $Dir "panel.pid"
$LogFile = Join-Path $Dir "panel.log"
$ErrLogFile = Join-Path $Dir "panel.err.log"
$Url = "http://127.0.0.1:$Port"

# 1. Compile audio-out.exe using built-in .NET Framework csc.exe (zero VS/SDK install required)
$NeedCompile = (-not (Test-Path $Bin)) -or ((Get-Item $Src).LastWriteTimeUtc -gt (Get-Item $Bin).LastWriteTimeUtc)
if ($NeedCompile) {
    $WinDir = if ($env:WINDIR) { $env:WINDIR } else { "C:\Windows" }
    $CscCandidates = @(
        "$WinDir\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
        "$WinDir\Microsoft.NET\Framework\v4.0.30319\csc.exe"
    )
    $Csc = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $Csc) {
        Write-Error "[virtual-mic-panel] 未找到 Windows 内置 .NET Framework 编译器 csc.exe"
        exit 1
    }
    Write-Host "[virtual-mic-panel] Compiling audio-out.exe via $Csc ..." -ForegroundColor Cyan
    & $Csc /nologo /optimize+ /target:exe /out:$Bin $Src
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $Bin)) {
        Write-Error "[virtual-mic-panel] 编译 audio-out.exe 失败"
        exit 1
    }
}

# 2. Resolve real bun.exe binary (strictly .exe so Start-Process never hits AppData\Roaming\npm\bun.ps1)
$BunExeCandidates = @(
    (Join-Path $LocalBinDir "bun.exe"),
    (Join-Path $UserHome ".bun\bin\bun.exe"),
    "$env:APPDATA\npm\node_modules\bun\bin\bun.exe",
    "$env:APPDATA\npm\node_modules\@oven\bun-windows-x64\bin\bun.exe"
)
$BunExe = $BunExeCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $BunExe) {
    $BunApp = Get-Command bun.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($BunApp) { $BunExe = $BunApp.Source }
}

if (-not $BunExe) {
    Write-Host "[virtual-mic-panel] 缺少 Bun 运行时 (bun.exe)，任选以下一种方式安装：" -ForegroundColor Yellow
    Write-Host '  方式A (国内推荐，走淘宝 npm 镜像秒装): npm install -g bun --registry=https://registry.npmmirror.com' -ForegroundColor Green
    Write-Host '  方式B (官方脚本): powershell -c "irm bun.sh/install.ps1 | iex"' -ForegroundColor Cyan
    exit 1
}

$FfmpegApp = Get-Command ffmpeg.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $FfmpegApp) {
    Write-Host "[virtual-mic-panel] 提示：未检测到 ffmpeg.exe（音频解码与倍速必需），请安装后重启脚本：" -ForegroundColor Yellow
    Write-Host "  winget install --id Gyan.FFmpeg -e" -ForegroundColor Green
    Write-Host "  (若国内连 GitHub 慢，可在 Mac 上用 ./pack-portable.sh --win-offline 直接打含 ffmpeg+bun+声卡驱动的离线整包)" -ForegroundColor DarkCyan
}

function Show-LanHint {
    try {
        $Ips = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
            Select-Object -ExpandProperty IPAddress -Unique
        if ($Ips) {
            foreach ($ip in $Ips) {
                Write-Host "[virtual-mic-panel] 局域网遥控地址: http://${ip}:$Port (注: 推流仍输出到本机虚拟声卡)" -ForegroundColor DarkCyan
            }
        }
    } catch {}
}

if ($Foreground) {
    Write-Host "[virtual-mic-panel] Starting in foreground at $Url (Bun: $BunExe)" -ForegroundColor Green
    if ($Lan) { Show-LanHint }
    if ($Open) { Start-Process $Url }
    Set-Location $Dir
    & $BunExe run (Join-Path $Dir "server.ts")
    exit $LASTEXITCODE
}

if (Test-Path $PidFile) {
    $OldPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Out-String).Trim()
    if ($OldPid -match "^\d+$") {
        $Existing = Get-Process -Id ([int]$OldPid) -ErrorAction SilentlyContinue
        if ($Existing) {
            try {
                $AliveResp = Invoke-RestMethod -Uri "$Url/api/status" -TimeoutSec 1 -ErrorAction Stop
                if ($AliveResp) {
                    Write-Host "[virtual-mic-panel] Already running (PID $OldPid) at $Url" -ForegroundColor Green
                    if ($Lan) { Show-LanHint }
                    if ($Open) { Start-Process $Url }
                    exit 0
                }
            } catch {}
        }
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
}

$Proc = Start-Process -FilePath $BunExe `
    -ArgumentList @("run", (Join-Path $Dir "server.ts")) `
    -WorkingDirectory $Dir `
    -WindowStyle Hidden `
    -RedirectStandardOutput $LogFile `
    -RedirectStandardError $ErrLogFile `
    -PassThru

Set-Content -Path $PidFile -Value $Proc.Id -Encoding ASCII

for ($i = 0; $i -lt 24; $i++) {
    try {
        $Resp = Invoke-RestMethod -Uri "$Url/api/status" -TimeoutSec 1 -ErrorAction Stop
        if ($Resp) {
            Write-Host "[virtual-mic-panel] Started daemon (PID $($Proc.Id)) at $Url" -ForegroundColor Green
            Show-LanHint
            if ($Open) { Start-Process $Url }
            exit 0
        }
    } catch {}
    if ($Proc.HasExited) {
        Write-Error "[virtual-mic-panel] 启动失败，请检查日志: $ErrLogFile"
        exit 1
    }
    Start-Sleep -Milliseconds 250
}

Write-Host "[virtual-mic-panel] Started (PID $($Proc.Id)), check $LogFile" -ForegroundColor Yellow
