# Perseid

Perseid is a **local-first desktop API client and sequential API testing workspace** — named after the Perseid meteor shower for how requests streak forward in ordered sequences — for building, organizing, documenting, and testing HTTP APIs, realtime streams, and multi-step workflows with **no account or cloud service required**.

- **Website:** [fadlanfasya.github.io/perseid](https://fadlanfasya.github.io/perseid/)
- **Desktop releases (Windows x64):** [GitHub Releases](https://github.com/fadlanfasya/perseid/releases/latest)
- **Headless CLI & MCP server (npm):** [`perseid-cli`](https://www.npmjs.com/package/perseid-cli)

## Download & Install

### Desktop App (Windows x64)

Download the latest release from [GitHub Releases](https://github.com/fadlanfasya/perseid/releases/latest):

| Package | Description |
| --- | --- |
| **`Perseid Setup 0.1.0.exe`** | Recommended. Per-user NSIS installer (no admin required, custom install path, Start Menu & Desktop shortcuts). Uninstalling preserves workspace data. |
| **`Perseid-0.1.0-portable.exe`** | Standalone portable executable — run directly without installation. |

> **Windows SmartScreen Notice:** Initial Windows builds are unsigned. Verify the SHA-256 checksum listed in the release notes, then choose **More info → Run anyway** on first launch.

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
- **Environments, Variables & Encrypted Secrets:** Resolve `{{variables}}` and built-in dynamic variables (`{{$uuid}}`, `{{$timestamp}}`, `{{$isoDate}}`, etc.) with inline hover/edit popovers; encrypt secret variables with the OS through Electron `safeStorage` (Windows DPAPI) and automatically redact them across history, reports, exports, and MCP output.
- **Sequential API Testing & Reporting:** Chain saved requests into ordered sequences, extract JSON/header values into runtime variables, run pre-request & post-response scripts, iterate CSV/JSON data tables, pause for interactive prompts, assert responses, and export searchable per-step reports to **HTML**, **Markdown**, or **JUnit XML**.
- **Realtime Streams:** Inspect live **WebSocket (`ws://` / `wss://`)** and **Server-Sent Events (SSE)** connections alongside HTTP requests.
- **Import & Built-in Docs:** Import collections from **Postman**, **OpenAPI 3.x** (JSON/YAML), **cURL**, or Perseid exports; browse local API docs and export Markdown documentation.
- **Local-First & Git-Friendly Storage:** Persist data atomically as versioned JSON in `%APPDATA%\perseid` by default, or switch to a **Git-native YAML folder workspace (`perseid.yaml`)** while keeping encrypted secrets isolated in a local vault.
- **Workspace UX:** Command Palette (`Ctrl+K`), side-by-side response diffing, searchable local history, and persistent Slate-Cobalt Dark and Light themes.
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

Variables marked `secret` in Perseid are encrypted with Electron's OS-backed `safeStorage` and are never returned in plaintext over CLI or MCP. When the MCP server edits `workspace.json`, existing encrypted secret ciphertexts are preserved untouched. Supply runtime secret values via `PERSEID_VAR_<KEY>` environment variables or the per-call `variables` argument; all secret values are automatically redacted from responses, history, and run reports.

### Exposed MCP tools & resources

- **Inspect:** `get_workspace_summary`, `list_requests`, `get_request`, `list_environments`, `list_sequences`, `get_sequence`, `get_history`, `get_run_reports`, `export_request_snippet`
- **Execute:** `send_saved_request`, `send_http_request`, `run_sequence`
- **Manage & import:** `create_collection`, `delete_collection`, `save_request`, `delete_request`, `upsert_environment`, `set_active_environment`, `save_sequence`, `delete_sequence`, `import_collection`
- **Resources:** `perseid://workspace`, `perseid://collections`, `perseid://environments`, `perseid://sequences`, `perseid://history`, `perseid://reports`

## Architecture

| Area | Choice |
| --- | --- |
| Desktop shell | Electron |
| User interface | React, TypeScript, and Vite |
| HTTP execution | Electron main process using Node.js `fetch` |
| Internal communication | Typed, validated IPC through `contextBridge` |
| Local data | Versioned atomic JSON in Electron `userData` or Git-native YAML folders (`perseid.yaml`) |
| Secret storage | OS-backed encryption through Electron `safeStorage` |
| Automated tests | Vitest for contracts, storage, secrets, request execution, sequences, and local API integration |

The main process owns storage, network access, and secret ciphertext. The renderer runs with context isolation, sandboxing, a restrictive Content Security Policy, and no direct Node.js integration.

## Development

Use Node.js 22.12 or newer.

```sh
npm install
npm run dev
```

The development command starts Vite and launches the Electron application. The `postinstall` script installs Electron with a project-local cache.

### Local fixture API

Run the deterministic development API in a separate terminal:

```sh
npm run test:server
```

It listens at `http://127.0.0.1:8787` by default (`GET /api/health`, `GET/POST /api/echo`, `GET/POST /api/users`, `GET /api/users/:userId`). Set `PORT` to change the port. Its contract is available at `fixtures/openapi.json`.

### Useful commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the Electron app in development mode |
| `npm test` | Run unit and local integration tests |
| `npm run typecheck` | Type-check all application and test TypeScript |
| `npm run build` | Type-check and create production renderer/main/preload/CLI bundles |
| `npm run build:cli` | Build the standalone CLI & MCP bundle and sync `packages/cli` |
| `npm run pack:cli` | Dry-run pack the publishable `perseid-cli` npm tarball |
| `npm run publish:cli` | Build and publish `perseid-cli` to npm |
| `npm run dist:win` | Build Windows NSIS installer and portable `.exe` into `dist/` |
| `npm run mcp` | Start the standalone Perseid MCP stdio server in development |
| `npm run preview` | Launch the production build in Electron |
| `npm run test:server` | Start the local fixture API |

## Project structure

```text
.github/workflows/
  deploy-website.yml       GitHub Pages deployment workflow for website/
fixtures/
  openapi.json             Representative OpenAPI 3.1 contract, including echo endpoint
packages/cli/
  package.json             Publishable npm package manifest for perseid-cli
  README.md                npm package documentation
scripts/
  build-cli.mjs            Bundles the standalone CLI & MCP server and syncs packages/cli
  install-electron.cjs     Project-local Electron installation
  test-server.ts           Local fixture API entry point
src/
  cli/                     Headless CLI (`perseid run`, `perseid list`, `perseid mcp`)
  main/                    Electron main process, HTTP/sequence/realtime runners, storage, validation, secrets
  mcp/                     Zero-dependency MCP JSON-RPC 2.0 stdio server, tools, and resources
  preload/                 Narrow typed contextBridge API
  renderer/                React workspace, request/response editors, sequences, reports, docs, streams
  shared/                  Domain, IPC, storage, sequence, import, snippet, and report contracts
tests/
  support/                 Reusable local HTTP test server
  *.test.ts                Unit and integration tests
website/                   Static marketing/home website deployed to GitHub Pages
docs/
  PLAN.md                  Full implementation and verification plan
```

## License

Licensed under the GNU General Public License v3.0 — see [LICENSE](LICENSE).
