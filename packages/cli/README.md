# perseid-cli

Standalone headless CLI and **Model Context Protocol (MCP)** stdio server for [Perseid](https://github.com/fadlanfasya/perseid), the local-first desktop API client and sequential API testing workspace.

Zero runtime dependencies. Works with both Perseid's default `workspace.json` and Git-friendly YAML workspace folders (`perseid.yaml`).

## Install

```bash
npm install -g perseid-cli
```

Or run directly without installing:

```bash
npx perseid-cli --help
```

## Commands

### List sequences and environments

```bash
perseid list
perseid list --workspace ./api-workspace
```

### Run a sequence in CI or terminal

```bash
perseid run "Account Provisioning Flow" \
  --workspace ./api-workspace \
  --env "Staging" \
  --var apiToken="$API_TOKEN" \
  --junit ./reports/junit.xml \
  --html ./reports/report.html \
  --markdown ./reports/report.md
```

Data-driven batch execution from CSV or JSON:

```bash
perseid run "Account Provisioning Flow" --data ./fixtures/users.csv
```

### Start the local MCP stdio server

Connect Claude Desktop, Cursor, VS Code, or Antigravity to your local Perseid workspace:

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

Optional flags for `perseid mcp`:

- `-w, --workspace <path>` — Path to `workspace.json` or a Git-native YAML folder (defaults to Perseid's local workspace or `PERSEID_WORKSPACE`)
- `-e, --env <name>` — Default environment name or ID
- `--proxy <url>` — Route HTTP requests through an HTTP/HTTPS proxy
- `--insecure` — Allow self-signed TLS certificates for local/staging endpoints

## Secret handling

Variables marked `secret` in Perseid are encrypted by the desktop app via OS storage and are never returned in plaintext over CLI or MCP. Supply runtime values via `--var KEY=VALUE` or `PERSEID_VAR_<KEY>` environment variables; secret values are automatically redacted from reports and MCP responses.

## License

GPL-3.0-only — see [LICENSE](https://github.com/fadlanfasya/perseid/blob/master/LICENSE).
