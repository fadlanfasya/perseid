# Perseid

Perseid is a **local-first desktop API client and sequential API testing workspace** — named after the Perseid meteor shower for how requests streak forward in ordered sequences — for building, organizing, documenting, and testing HTTP APIs.

The initial release targets Windows and requires no account or cloud service.

## Project status

**Phase 5 complete.** Perseid supports Postman/OpenAPI 3.x collection import, pre-request & post-response scripting, sequential API testing, and OS-backed secret encryption.

## Current features

- Create, edit, duplicate, and delete saved requests.
- Organize requests into collections and nested folders.
- Create environments and manage enabled, disabled, plaintext, and secret variables.
- Select an active environment for the workspace.
- Configure request timeout and history/report retention settings.
- Save all workspace data through validated typed IPC.
- Persist data as versioned JSON using temporary-file writes and atomic replacement.
- Encrypt secret values with the operating system through Electron `safeStorage`.
- Keep saved secret ciphertext out of the renderer and redact secret values from text.
- Send HTTP and HTTPS requests with query parameters and headers.
- Configure Basic, Bearer, and API-key authentication using secret references.
- Send raw JSON/text/XML, URL-encoded, and multipart request bodies.
- Resolve `{{variables}}` from the active environment in URLs, headers, and bodies.
- Cancel requests, apply per-request timeouts, and cap response previews at 5 MB.
- Browse and search local request history with response details and secret redaction.
- Build sequences from saved requests, reorder steps, and run them in order.
- Extract JSON fields or headers into runtime `{{variables}}` for later steps.
- Assert status codes, headers, and JSON values; stop after a failed step and cancel active runs.
- Mark extracted values as secret so they stay redacted in history and reports.
- Review searchable per-step reports, with configurable retention per sequence.
- Switch between persistent Slate-Cobalt Dark and Light themes.

## Planned features

- Package and verify a Windows installer in Phase 6.

## Architecture

| Area | Choice |
| --- | --- |
| Desktop shell | Electron |
| User interface | React, TypeScript, and Vite |
| HTTP execution | Electron main process using Node.js `fetch` |
| Internal communication | Typed, validated IPC through `contextBridge` |
| Local data | Versioned workspace, history, and run-report JSON with atomic replacement in Electron `userData` |
| Secret storage | OS-backed encryption through Electron `safeStorage` |
| Automated tests | Vitest for contracts, storage, secrets, request execution, sequences, and local API integration |

The main process owns storage, network access, and secret ciphertext. The renderer runs with context isolation, sandboxing, a restrictive Content Security Policy, and no direct Node.js integration.

### Renderer design system

The app uses a token-first Slate-Cobalt design system (`tokens.css`, `base.css`, `styles.css`): calm deep-slate dark default with a clean light studio mode, semantic HTTP method colors, interactive `{{variable}}` hover/edit popovers, a unified HTTP command bar, and a side-by-side split Request/Response workbench. The theme toggle is stored locally as `perseid-theme`; no renderer state or API wiring changes when switching modes.

### Local data

The workspace, request history, and sequence reports are stored in versioned JSON files inside Electron's application-specific `userData` directory. Non-secret values are JSON plaintext; variables marked secret are stored only as OS-encrypted ciphertext. No workspace data is sent to a cloud service.

## Getting started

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

It listens at `http://127.0.0.1:8787` by default and exposes:

- `GET /api/health`
- `GET /api/echo` — returns received URL and headers
- `POST /api/echo` — returns received URL, headers, and body
- `GET /api/users`
- `POST /api/users`
- `GET /api/users/:userId`

Set the `PORT` environment variable to use another port. Its contract is available at `fixtures/openapi.json`.

### Useful commands

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the Electron app in development mode |
| `npm test` | Run unit and local integration tests |
| `npm run typecheck` | Type-check all application and test TypeScript |
| `npm run build` | Type-check and create production renderer/main/preload/CLI bundles |
| `npm run build:cli` | Build the standalone CLI & MCP binary (`out/cli/index.cjs`) |
| `npm run mcp` | Start the standalone Perseid MCP stdio server in development |
| `npm run preview` | Launch the production build in Electron |
| `npm run test:server` | Start the local fixture API |

## MCP server

Perseid includes a standalone **Model Context Protocol (MCP)** stdio server bundled with the CLI so AI agents and MCP clients can inspect your workspace, send HTTP requests, run test sequences, manage collections/environments/sequences, and import Postman/OpenAPI/cURL specs without opening the desktop app.

### Running the MCP server

Build the standalone bundle once (`npm run build:cli`), then register `perseid mcp` in your MCP client config (for example Claude Desktop, Cursor, or Antigravity):

```json
{
  "mcpServers": {
    "perseid": {
      "command": "node",
      "args": ["D:/Personal/Perseid/perseid/out/cli/index.cjs", "mcp"],
      "env": {
        "PERSEID_VAR_API_TOKEN": "your-runtime-token"
      }
    }
  }
}
```

Optional CLI flags for `perseid mcp`:

- `-w, --workspace <path>` — path to a specific `workspace.json` (defaults to the local Perseid app workspace, or `PERSEID_WORKSPACE`)
- `-e, --env <name>` — default environment name or ID
- `--proxy <url>` — route HTTP requests through an HTTP/HTTPS proxy
- `--insecure` — allow self-signed TLS certificates for local/staging endpoints

### Secret handling

Variables marked `secret` in Perseid are encrypted with Electron's OS-backed `safeStorage` and are never returned in plaintext over MCP. When the MCP server edits `workspace.json`, existing encrypted secret ciphertexts are preserved untouched. Supply runtime secret values via `PERSEID_VAR_<KEY>` environment variables or the per-call `variables` argument; all secret values are automatically redacted from responses, history, and run reports.

### Exposed MCP tools & resources

- **Inspect:** `get_workspace_summary`, `list_requests`, `get_request`, `list_environments`, `list_sequences`, `get_sequence`, `get_history`, `get_run_reports`, `export_request_snippet`
- **Execute:** `send_saved_request`, `send_http_request`, `run_sequence`
- **Manage & import:** `create_collection`, `delete_collection`, `save_request`, `delete_request`, `upsert_environment`, `set_active_environment`, `save_sequence`, `delete_sequence`, `import_collection`
- **Resources:** `perseid://workspace`, `perseid://collections`, `perseid://environments`, `perseid://sequences`, `perseid://history`, `perseid://reports`

## Project structure

```text
fixtures/
  openapi.json             Representative OpenAPI 3.1 contract, including echo endpoint
scripts/
  build-cli.mjs            Bundles the standalone CLI & MCP server into out/cli/index.cjs
  install-electron.cjs     Project-local Electron installation
  test-server.ts           Local fixture API entry point
src/
  cli/                     Headless CLI (`perseid run`, `perseid list`, `perseid mcp`)
  main/                    Electron main process, HTTP/sequence runners, storage, validation, and secrets
  mcp/                     Zero-dependency MCP JSON-RPC 2.0 stdio server, tools, and resources
  preload/                 Narrow typed contextBridge API
  renderer/                React workspace, request/response editors, sequences, reports, and UI utilities
  shared/                  Domain, IPC, storage, sequence, import, snippet, and report contracts
tests/
  support/                 Reusable local HTTP test server
  *.test.ts                Unit and integration tests
docs/
  PLAN.md                  Full implementation and verification plan
```

## Product principles

- **Local-first:** collections and reports stay on the user's device.
- **Secure by default:** isolate the renderer, validate IPC messages, encrypt secrets, and redact them from reports.
- **Small initial scope:** deliver the core workflow before adding accounts, collaboration, scripting, or load testing.
- **Contract-aware:** use OpenAPI specifications and explicit internal data contracts to guide implementation and verification.

## Documentation

See [docs/PLAN.md](docs/PLAN.md) for the detailed implementation and verification plan.
