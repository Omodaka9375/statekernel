# Windows build script for the Rust kernel
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
wasm-pack build --target web --release --out-dir pkg
