# Start the router if it is not already running, then launch Claude Code against
# it. Both environment variables are set for this shell only.
#
# ASCII only on purpose: Windows PowerShell 5.1 reads a BOM-less script as ANSI,
# and a stray non-ASCII byte turns into a parser error rather than a typo.
$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $PSScriptRoot
$port = 3456
$configPath = Join-Path $repo "config.local.json"
if (Test-Path $configPath) {
    $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
    if ($cfg.port) { $port = $cfg.port }
}
$url = "http://127.0.0.1:$port"

function Test-Router {
    try {
        Invoke-RestMethod -Uri "$url/status" -TimeoutSec 2 | Out-Null
        return $true
    } catch {
        return $false
    }
}

if (-not (Test-Router)) {
    Write-Host "Starting router on $url ..."
    $logDir = Join-Path $repo "logs"
    if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
    $outLog = Join-Path $logDir "router.log"
    $errLog = Join-Path $logDir "router.err.log"
    # Launched through cmd.exe on purpose: Start-Process cannot run npm directly
    # (Get-Command npm resolves to npm.ps1 on a normal Node install), whereas cmd
    # resolves npm.cmd from PATH the way a shell would.
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "npm", "start" -WorkingDirectory $repo -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden

    $up = $false
    foreach ($i in 1..30) {
        Start-Sleep -Seconds 1
        if (Test-Router) { $up = $true; break }
    }
    if (-not $up) {
        Write-Error "Router did not come up - see $outLog"
        exit 1
    }
}

$env:ANTHROPIC_BASE_URL = $url
if (-not $env:ANTHROPIC_AUTH_TOKEN) { $env:ANTHROPIC_AUTH_TOKEN = "dummy" }
& claude @args
