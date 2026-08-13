$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

& "$PSScriptRoot\prepare-tauri.ps1"

npm run tauri:build
Write-Host ""
Write-Host "Build artifacts are in src-tauri\target\release\bundle\"
