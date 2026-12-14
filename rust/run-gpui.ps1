param(
    [switch]$Release,
    [switch]$BuildOnly
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Manifest = Join-Path $PSScriptRoot "Cargo.toml"
$FxcShim = Join-Path $PSScriptRoot ".tools\fxc.exe"
$ToolsDir = (Join-Path $RepoRoot "poc-cpui\.tools") -replace '\\', '/'
$DllTool = "$ToolsDir/llvm-dlltool.exe"

$env:GPUI_FXC_PATH = $FxcShim
$env:RUSTFLAGS = "-C dlltool=$DllTool -C link-arg=-B$ToolsDir/"

$cmd = if ($BuildOnly) { "build" } else { "run" }
$argsList = @("+stable-x86_64-pc-windows-gnu", $cmd, "--manifest-path", $Manifest, "-p", "perseid-gpui")
if ($Release) {
    $argsList += "--release"
}

Write-Host "Running: cargo $($argsList -join ' ')"
& cargo @argsList
