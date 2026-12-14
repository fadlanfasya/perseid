# Perseid — Native Rust + GPUI

Native GPU-accelerated desktop client for Perseid built with **Rust**, **GPUI Fast**, and **`gpui-component`** (`gpui-kit`), sharing the exact `workspace.json` / `history.json` / `run-reports.json` v1 storage schema and Slate-Cobalt Dark/Light design system with the Electron version.

## Implemented Features

- **Core (`crates/perseid-core`)**:
  - Electron-compatible `workspace.json`, `history.json`, and `run-reports.json` atomic storage (schema v1).
  - Native Windows DPAPI (`CryptProtectData` / `CryptUnprotectData`) secret encryption & redaction.
  - `{{variable}}` + dynamic variable interpolation (`{{$uuid}}`, `{{$timestamp}}`, `{{$isoDate}}`, `{{$randomInt}}`, etc.) and collection/folder auth & header inheritance.
  - Native HTTP engine (`ureq` + Windows SChannel TLS) with 5 MB response cap, proxy, and insecure TLS option.
  - Importers for **Postman Collection v2.0/v2.1 JSON**, **OpenAPI 3.x JSON**, **Perseid JSON**, and **cURL** (including paste-in-URL-bar auto-parse).
  - Code snippet generators (`cURL`, `JavaScript fetch`, `Python requests`, `Rust reqwest`, `Go net/http`).
  - Sequential test runner (`execute_sequence`), JSON path flattener, and LCS line diff.
- **Native GPUI App (`crates/perseid-gpui`)**:
  - Slate-Cobalt Dark & Light themes with embedded Win32 `ComCtl32 v6` / `PerMonitorV2` manifest (`build.rs`).
  - Slim 76px Activity Rail, 268px Collections sidebar (collapse all, filter, Import, `+ Col`), open request tabs, and resizable Split/Stack workbench.
  - **Interactive `{{variable}}` Strip & Variable Popover** for inspecting and editing active environment variables inline.
  - **Environments & Secrets** editor with DPAPI encryption, Plain/Secret toggle, reveal/mask eye control, and instant secret replacement.
  - **Command Palette (`Ctrl+K`)**, **Code Snippets**, **Response JSON Paths**, **Response Diff**, **History** (filter/save/clear), **Sequences & Reports**, **Local API Docs**, **Streams (SSE)**, and **Settings**.

## Run & Test

```powershell
# Run native GPUI app (uses GNU + built-in d3dcompiler_47.dll shim)
.\rust\run-gpui.ps1

# Build optimized release binary
.\rust\run-gpui.ps1 -Release -BuildOnly
```
