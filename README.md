# Perseid

Perseid is a **local-first desktop API client and sequential API testing workspace** — named after the Perseid meteor shower for how requests streak forward in ordered sequences — for building, organizing, documenting, and testing HTTP APIs, realtime streams, and multi-step workflows with **no account or cloud service required**.

- **Website:** [fadlanfasya.github.io/perseid](https://fadlanfasya.github.io/perseid/)
- **Desktop releases (Windows x64):** [GitHub Releases](https://github.com/fadlanfasya/perseid/releases/latest)
- **Headless CLI & MCP server (npm):** [`perseid-cli`](https://www.npmjs.com/package/perseid-cli)

## Download & Install

### Desktop App (Windows x64)

Built with **Go, Wails v2, and native Windows WebView2** — fast startup, tiny footprint, no bundled Chromium or Node.js runtime. Download the latest release from [GitHub Releases](https://github.com/fadlanfasya/perseid/releases/latest):

| Package | Size | Description |
| --- | --- | --- |
| **`Perseid Setup 0.1.0.exe`** | **5.2 MB** | Recommended. Per-user NSIS installer (no admin required, custom install path, Start Menu & Desktop shortcuts). Uninstalling preserves workspace data. |
| **`Perseid-0.1.0-portable.exe`** | **17.9 MB** | Standalone portable executable — run directly without installation. |

> **Windows SmartScreen Notice:** Initial Windows builds are unsigned. Verify the SHA-256 checksum listed in `SHA256SUMS.txt` / the release notes, then choose **More info → Run anyway** on first launch.

### Headless CLI & MCP Server (`perseid-cli`)

Install globally from npm (Node.js 20+, zero runtime dependencies):

```sh
npm install -g perseid-cli
```

Or run directly with `npx`:

```sh
npx perseid-cli list
npx perseid-cli run "Account Provisioning Flow" --junit ./reports/junit.xml --html ./reports/report.html
```

## Project status

**v0.1.0 released** for Windows x64, with the standalone CLI & MCP server published on npm as [`perseid-cli`](https://www.npmjs.com/package/perseid-cli).

## Features

- **HTTP Workbench & Collections:** Create, edit, duplicate, and organize HTTP/HTTPS requests in nested folders with collection/folder-level auth & header inheritance, Basic/Bearer/API-Key auth, raw/GraphQL/URL-encoded/multipart bodies (including file-to-Base64 bindings), Cookie Jar, proxy & self-signed TLS controls, and code snippet export (`cURL`, `JS fetch`, `JS axios`, `Python requests`, `Go net/http`, `Raw HTTP`).
- **Environments, Variables & Lockable Secret Vault:** Resolve `{{variables}}` and built-in dynamic variables (`{{$uuid}}`, `{{$timestamp}}`, `{{$isoDate}}`, etc.) with inline hover/edit popovers; encrypt secret variables with native **Windows DPAPI** (`CryptProtectData`), inspect/copy/edit them in a dedicated **Secret Vault** (and inline in Environments) protected by an optional **PIN/passphrase lock** (`scrypt`), and automatically redact them across history, reports, exports, and MCP output.
- **Sequential API Testing & Reporting:** Chain saved requests into ordered sequences, extract JSON/header values into runtime variables, run pre-request & post-response scripts, iterate CSV/JSON data tables, pause for interactive prompts, assert responses, and export searchable per-step reports to **HTML**, **Markdown**, or **JUnit XML**.
- **Realtime Streams:** Inspect live **WebSocket (`ws://` / `wss://`)** and **Server-Sent Events (SSE)** connections alongside HTTP requests.
- **Import & Built-in Docs:** Import collections from **Postman**, **OpenAPI 3.x** (JSON/YAML), **cURL**, or Perseid exports; browse local API docs and export Markdown documentation.
- **Local-First & Git-Friendly Storage:** Persist data atomically as versioned JSON in `%APPDATA%\perseid` by default, or switch to a **Git-native YAML folder workspace (`perseid.yaml`)** while keeping encrypted secrets isolated in a local vault.
- **Workspace UX:** Command Palette (`Ctrl+K`), sidebar Secret Vault quick-lock footer, side-by-side response diffing, searchable local history, and persistent Slate-Cobalt Dark and Light themes.
- **Headless CLI & MCP Server:** Run sequences in CI or connect AI agents locally over MCP stdio via [`perseid-cli`](https://www.npmjs.com/package/perseid-cli).

## Planned features

- Package signed Windows, macOS (`.dmg`), and Linux (`.AppImage`) releases.

## MCP server

Perseid includes a standalone **Model Context Protocol (MCP)** stdio server published in [`perseid-cli`](https://www.npmjs.com/package/perseid-cli) so AI agents and MCP clients can inspect your workspace, send HTTP requests, run test sequences, manage collections/environments/sequences, and import Postman/OpenAPI/cURL specs without opening the desktop app.

### Running the MCP server

Register `perseid-cli` in your MCP client config (Claude Desktop, Cursor, VS Code, or Antigravity):

```json
{
  "mcpServers": {
    "perseid": {
      "command": "npx",
      "args": ["-y", "perseid-cli", "mcp"],
      "env": {
        "PERSEID_VAR_API_TOKEN": "your-runtime-token"
      }
    }
  }
}
```

Optional CLI flags for `perseid mcp`:

- `-w, --workspace <path>` — path to a specific `workspace.json` or Git-native YAML folder (defaults to the local Perseid app workspace, or `PERSEID_WORKSPACE`)
- `-e, --env <name>` — default environment name or ID
- `--proxy <url>` — route HTTP requests through an HTTP/HTTPS proxy
- `--insecure` — allow self-signed TLS certificates for local/staging endpoints

### Secret handling

Variables marked `secret` in Perseid are encrypted with native **Windows DPAPI** (`CryptProtectData`) — or Electron `safeStorage` in legacy dev builds — and are never returned in plaintext over CLI or MCP. When the MCP server edits `workspace.json`, existing encrypted secret ciphertexts are preserved untouched. Supply runtime secret values via `PERSEID_VAR_<KEY>` environment variables or the per-call `variables` argument; all secret values are automatically redacted from responses, history, and run reports.

### Exposed MCP tools & resources

- **Inspect:** `get_workspace_summary`, `list_requests`, `get_request`, `list_environments`, `list_sequences`, `get_sequence`, `get_history`, `get_run_reports`, `export_request_snippet`
- **Execute:** `send_saved_request`, `send_http_request`, `run_sequence`
- **Manage & import:** `create_collection`, `delete_collection`, `save_request`, `delete_request`, `upsert_environment`, `set_active_environment`, `save_sequence`, `delete_sequence`, `import_collection`
- **Resources:** `perseid://workspace`, `perseid://collections`, `perseid://environments`, `perseid://sequences`, `perseid://history`, `perseid://reports`

## Architecture

| Area | Choice |
| --- | --- |
| Desktop shell | **Wails v2 (Go + native Windows WebView2)** (`5.2 MB` NSIS installer / `17.9 MB` portable `.exe`) |
| User interface | React 19, TypeScript, and Vite |
| HTTP, streams & scripts | Go `net/http`, `gorilla/websocket`, SSE parser, and `goja` JavaScript engine for pre/post scripts |
| Internal communication | Typed Wails Go bindings (`window.go.main.App`) bridged to a shared renderer API |
| Local data | Versioned atomic JSON in `%APPDATA%\perseid` or Git-native YAML folders (`perseid.yaml`) |
| Secret Vault | Native Windows DPAPI (`crypt32.dll` `CryptProtectData`) + optional `scrypt` PIN/passphrase lock |
| Headless CLI & MCP | Standalone zero-dependency Node.js bundle (`perseid-cli`) sharing the same workspace format |
| Automated tests | Go `testing` (`desktop/app_test.go`) + Vitest for contracts, storage, secrets, HTTP, sequences, and MCP |

The Go backend owns local storage, HTTP/WebSocket/SSE execution, script sandboxing, and DPAPI secret decryption; the WebView2 renderer communicates exclusively through typed Go bindings. (The legacy Electron shell in `src/main/` remains in-repo for compatibility and automated Electron tests.)

## Development

Prerequisites:
- **Node.js 22.12+** (frontend, Vitest, and CLI/MCP build)
- **Go 1.24+** and **Wails v2 CLI** (`go install github.com/wailsapp/wails/v2/cmd/wails@latest`) for the desktop app

```sh
npm install
npm run dev:wails
```

`npm run dev:wails` starts the Vite frontend dev server and launches the live Go + WebView2 desktop app with hot reload.

### Local fixture API

Run the deterministic development API in a separate terminal:

```sh
npm run test:server
```

It listens at `http://127.0.0.1:8787` by default (`GET /api/health`, `GET/POST /api/echo`, `GET/POST /api/users`, `GET /api/users/:userId`). Set `PORT` to change the port. Its contract is available at `fixtures/openapi.json`.

### Useful commands

| Command | Purpose |
| --- | --- |
| `npm run dev:wails` | Start the Go + Wails desktop app in development mode |
| `npm run build:wails` | Type-check, build UI, and compile the Wails desktop binary into `desktop/build/bin/` |
| `npm run dist:wails` | Build Windows portable `.exe`, NSIS installer, and `SHA256SUMS.txt` into `dist-wails/` |
| `npm run test:go` | Run Go backend unit and HTTP/Vault/script tests (`desktop/`) |
| `npm test` | Run TypeScript/Vitest unit and local integration tests |
| `npm run typecheck` | Type-check all application and test TypeScript |
| `npm run build:cli` | Build the standalone CLI & MCP bundle and sync `packages/cli` |
| `npm run pack:cli` | Dry-run pack the publishable `perseid-cli` npm tarball |
| `npm run publish:cli` | Build and publish `perseid-cli` to npm |
| `npm run mcp` | Start the standalone Perseid MCP stdio server in development |
| `npm run test:server` | Start the local fixture API |
| `npm run dev` | Start the legacy Electron shell in development mode |

## Project structure

```text
.github/workflows/
  deploy-website.yml       GitHub Pages deployment workflow for website/
desktop/
  app.go                   Wails v2 Go backend bindings and lifecycle
  http_engine.go           HTTP/HTTPS runner, proxy, TLS, cookies, redirects
  sequence_runner.go       Ordered sequence engine, extractors, assertions, reports
  realtime.go              WebSocket and Server-Sent Events (SSE) stream manager
  scripts.go               Embedded Goja JS pre-request and post-response runner
  storage.go               Atomic JSON and Git-native YAML (`perseid.yaml`) storage
  secrets_windows.go       Native Windows DPAPI encryption/decryption & redaction
  vault.go                 Lockable Secret Vault (optional scrypt PIN/passphrase)
  build/windows/installer/ NSIS installer script (`perseid.nsi`)
fixtures/
  openapi.json             Representative OpenAPI 3.1 contract, including echo endpoint
packages/cli/
  package.json             Publishable npm package manifest for perseid-cli
  README.md                npm package documentation
scripts/
  build-cli.mjs            Bundles the standalone CLI & MCP server and syncs packages/cli
  build-wails-release.mjs  Builds Wails portable `.exe`, NSIS installer, and SHA256SUMS.txt
  test-server.ts           Local fixture API entry point
src/
  cli/                     Headless CLI (`perseid run`, `perseid list`, `perseid mcp`)
  mcp/                     Zero-dependency MCP JSON-RPC 2.0 stdio server, tools, and resources
  renderer/                React workspace (requests, sequences, reports, docs, streams, Vault)
  shared/                  Domain, IPC, storage, sequence, import, snippet, and report contracts
  main/, preload/          Legacy Electron shell and preload bridge
tests/
  support/                 Reusable local HTTP test server
  *.test.ts                Unit and integration tests
website/                   Static marketing/home website deployed to GitHub Pages
docs/
  PLAN.md                  Full implementation and verification plan
```

## License

Licensed under the GNU General Public License v3.0 — see [LICENSE](LICENSE).
