$ErrorActionPreference = "Stop"

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) {
    throw "Node.js not found. Please install Node.js 18 or newer."
}

$binaryDir = Join-Path $PSScriptRoot "..\src-tauri\binaries"
$target = Join-Path $binaryDir "node-x86_64-pc-windows-msvc.exe"

New-Item -ItemType Directory -Path $binaryDir -Force | Out-Null
Copy-Item -LiteralPath $node -Destination $target -Force

Write-Host "Tauri Node sidecar prepared:"
Write-Host $target
