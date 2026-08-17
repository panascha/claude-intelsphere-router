# Start the router if it is not already running, then launch Claude Code against
# it. Both environment variables are set for this shell only.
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
    try { Invoke-RestMethod -Uri "$url/status" -TimeoutSec 2 | Out-Null; return $true }
    catch { return $false }
}

if (-not (Test-Router)) {
    Write-Host "Starting router on $url ..."
    $logDir = Join-Path $repo "logs"
    if (-not (Test-Path $logDir)) { New-Item -ItemType Directory -Path $logDir | Out-Null }
    Start-Process -FilePath "npm" -ArgumentList "start" -WorkingDirectory $repo `
        -RedirectStandardOutput (Join-Path $logDir "router.log") `
        -RedirectStandardError (Join-Path $logDir "router.err.log") `
        -WindowStyle Hidden
    $up = $false
    foreach ($i in 1..30) {
        Start-Sleep -Seconds 1
        if (Test-Router) { $up = $true; break }
    }
    if (-not $up) {
        Write-Error "Router did not come up — see $logDir\router.log"
        exit 1
    }
}

$env:ANTHROPIC_BASE_URL = $url
if (-not $env:ANTHROPIC_AUTH_TOKEN) { $env:ANTHROPIC_AUTH_TOKEN = "dummy" }
& claude @args
