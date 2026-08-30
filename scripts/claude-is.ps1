# Start the router if it is not already running, then launch Claude Code against
# it. Both environment variables are set for this shell only.
#
# On launch this also self-updates (git pull) and installs prerequisites, so a
# first-time user can go from a fresh clone (or the profile `claude-is` command)
# to a working session in one step.
#
# ASCII only on purpose: Windows PowerShell 5.1 reads a BOM-less script as ANSI,
# and a stray non-ASCII byte turns into a parser error rather than a typo.
$ErrorActionPreference = "Stop"

$repo = Split-Path -Parent $PSScriptRoot
$port = 3456
$configPath = Join-Path $repo "config.local.json"
$examplePath = Join-Path $repo "config.example.json"

# --- Self-update -----------------------------------------------------------
# Pull only when this really is a git clone with git available. People we share
# this with may have downloaded the GitHub ZIP (no .git) or be offline; every
# failure here is a warning, never fatal. The pulled code lands on the NEXT
# launch: PowerShell has already parsed this file, so it cannot re-run itself.
$pulled = $false
if ((Test-Path (Join-Path $repo ".git")) -and (Get-Command git -ErrorAction SilentlyContinue)) {
    try {
        $before = (& git -C $repo rev-parse HEAD 2>$null)
        & git -C $repo pull --ff-only 2>&1 | Out-Null
        $after = (& git -C $repo rev-parse HEAD 2>$null)
        if ($before -and $after -and ($before -ne $after)) {
            $pulled = $true
            Write-Host "[claude-is] updated $before -> $after (restart to pick up router changes)"
        }
    } catch {
        Write-Host "[claude-is] git pull skipped: $($_.Exception.Message)"
    }
}

# --- Prerequisites ---------------------------------------------------------
# Node >= 20 (package.json engines). We cannot install Node for the user, so
# point them at the download and stop with a message they can actually read.
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "Node.js is not installed. Install Node 20+ from https://nodejs.org/ then re-run."
    exit 1
}
$nodeMajor = 0
try { $nodeMajor = [int](((& node -v) -replace '^v', '').Split('.')[0]) } catch { }
if ($nodeMajor -lt 20) {
    Write-Error "Node $(& node -v) is too old. Install Node 20+ from https://nodejs.org/ then re-run."
    exit 1
}

# Claude Code CLI. This one we CAN install, so offer it.
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Write-Host "Claude Code CLI ('claude') is not installed."
    $ans = Read-Host "Install it now with 'npm i -g @anthropic-ai/claude-code'? [Y/n]"
    if ($ans -eq "" -or $ans -match '^[Yy]') {
        & cmd.exe /c "npm" "i" "-g" "@anthropic-ai/claude-code"
        if ($LASTEXITCODE -ne 0) { Write-Error "Claude Code install failed (exit $LASTEXITCODE)"; exit 1 }
    } else {
        Write-Error "Claude Code is required. Install it, then re-run."
        exit 1
    }
}

# --- Dependencies ----------------------------------------------------------
# Install when node_modules is absent OR the pull moved HEAD (which may have
# bumped package.json/lock while node_modules stayed put).
$nodeModules = Join-Path $repo "node_modules"
if ((-not (Test-Path $nodeModules)) -or $pulled) {
    Write-Host "Installing dependencies (npm install) ..."
    Push-Location $repo
    try {
        & cmd.exe /c "npm" "install"
        if ($LASTEXITCODE -ne 0) { Write-Error "npm install failed (exit $LASTEXITCODE)"; exit 1 }
    } finally {
        Pop-Location
    }
}

# --- API key ---------------------------------------------------------------
# Prompt for the single IntelSphere key if config.local.json is missing or still
# holds the placeholder.
$needsKey = $false
if (-not (Test-Path $configPath)) {
    $needsKey = $true
} else {
    try {
        $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
        $key = $cfg.intelsphere.apiKey
        if (-not $key -or $key -eq "PASTE_YOUR_INTELSPHERE_API_KEY_HERE") { $needsKey = $true }
    } catch {
        $needsKey = $true
    }
}

if ($needsKey) {
    Write-Host ""
    $apiKey = Read-Host "Enter your IntelSphere API Key"
    if (-not $apiKey) { Write-Error "No key provided - aborting"; exit 1 }
    # Load example as template, set the key, write UTF-8 without BOM (JSON.parse chokes on a BOM).
    $example = Get-Content $examplePath -Raw | ConvertFrom-Json
    if (-not $example.intelsphere) { $example | Add-Member -NotePropertyName intelsphere -NotePropertyValue @{} }
    $example.intelsphere.apiKey = $apiKey
    $json = $example | ConvertTo-Json -Depth 10
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($configPath, $json, $utf8NoBom)
    Write-Host "Saved config.local.json"
}

# Read the port now config.local.json is guaranteed to exist.
if (Test-Path $configPath) {
    try {
        $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
        if ($cfg.port) { $port = [int]$cfg.port }
    } catch { }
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
    $log = Join-Path $logDir "router.log"
    # Simple rotation: roll at ~5 MB, keep one previous generation.
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt 5MB)) {
        Move-Item -Force $log "$log.1"
    }
    # Launched through cmd.exe on purpose: Start-Process cannot run npm directly
    # (Get-Command npm resolves to npm.ps1 on a normal Node install), whereas cmd
    # resolves npm.cmd from PATH the way a shell would. Append + 2>&1 keeps one
    # rotating log file instead of the two truncating streams -Redirect* forces.
    Start-Process -FilePath "cmd.exe" -ArgumentList "/c npm start >> `"$log`" 2>&1" `
        -WorkingDirectory $repo -WindowStyle Hidden | Out-Null

    $up = $false
    foreach ($i in 1..30) {
        Start-Sleep -Seconds 1
        if (Test-Router) { $up = $true; break }
    }
    if (-not $up) {
        Write-Host "[claude-is] router did not come up - last log lines:" -ForegroundColor Red
        if (Test-Path $log) { Get-Content $log -Tail 15 }
        exit 1
    }
}

$env:ANTHROPIC_BASE_URL = $url
if (-not $env:ANTHROPIC_AUTH_TOKEN) { $env:ANTHROPIC_AUTH_TOKEN = "dummy" }
Write-Host "[claude-is] ANTHROPIC_BASE_URL=$url"
& claude @args
exit $LASTEXITCODE
