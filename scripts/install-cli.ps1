# One-time install: appends a thin `claude-is` function to the PowerShell
# profile. It just calls scripts/claude-is.ps1 in this repo, so `git pull`
# updates behavior — re-running this is never needed for updates.
#
# This is also run on every `start.bat` launch, so it must be idempotent AND
# self-healing: the function line bakes in an ABSOLUTE path to this repo, so if
# the repo is moved or re-cloned elsewhere the old line would silently point at
# a missing file. When the marker is present we verify the recorded path and
# rewrite it if it drifted.

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$launcher = Join-Path $repo "scripts\claude-is.ps1"
$marker = "# claude-is launcher (claude-intelsphere-router)"
$fnLine = "function claude-is { & `"$launcher`" @args }"

if (-not (Test-Path $PROFILE)) {
  New-Item -ItemType File -Path $PROFILE -Force | Out-Null
}

$lines = @(Get-Content -Path $PROFILE -ErrorAction SilentlyContinue)
$markerIdx = -1
for ($i = 0; $i -lt $lines.Count; $i++) {
  if ($lines[$i] -eq $marker) { $markerIdx = $i; break }
}

if ($markerIdx -ge 0) {
  # Marker present. The function line is the next line; check it still points here.
  $fnIdx = $markerIdx + 1
  if ($fnIdx -lt $lines.Count -and $lines[$fnIdx] -eq $fnLine) {
    Write-Host "[install-cli] already installed in $PROFILE - nothing to do (updates come via git pull)"
  } else {
    if ($fnIdx -lt $lines.Count) { $lines[$fnIdx] = $fnLine } else { $lines += $fnLine }
    Set-Content -Path $PROFILE -Value $lines -Encoding UTF8
    Write-Host "[install-cli] updated claude-is path in $PROFILE to $launcher"
  }
} else {
  $snippet = "`r`n$marker`r`n$fnLine`r`n"
  Add-Content -Path $PROFILE -Value $snippet
  Write-Host "[install-cli] added claude-is to $PROFILE"
  Write-Host "[install-cli] open a NEW PowerShell (or run '. `$PROFILE') then use: claude-is"
}
