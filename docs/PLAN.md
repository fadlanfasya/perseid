# Hubbro Forge Implementation Plan

## 1. Product scope

Hubbro Forge will be a Windows-first, local-only desktop API client with:

- HTTP request building and response inspection
- Collections, folders, environments, and request history
- Sequential API testing with variables and assertions
- Persistent test reports
- OpenAPI 3.x import and export
- Searchable local API documentation

The first release will not require a backend service, user account, or cloud synchronization.

## 2. Technology and architecture

### Stack

- Electron for the desktop application
- React and TypeScript for the user interface
- Vite for renderer development and builds
- Node.js APIs in the Electron main process for HTTP and filesystem access
- Vitest for domain and integration tests
- Electron end-to-end tests for critical user workflows

### Process boundaries

```text
React renderer
  Request builder, collections, environments, documentation, and reports
                         |
                 Typed, validated IPC
                         |
Electron main process
  HTTP engine, storage, sequence runner, OpenAPI conversion, and secrets
                   |                       |
              HTTP APIs              Local application data
```

Security requirements:

- Enable context isolation and disable renderer Node.js integration.
- Expose only allowlisted operations through `contextBridge`.
- Validate IPC payloads and restrict filesystem access to approved paths and file dialogs.
- Execute network requests in the main process to avoid browser CORS restrictions.
- Keep custom test scripting out of the initial release.

## 3. Local data and contracts

Define TypeScript contracts and versioned storage schemas before implementing persistence.

Core entities:

- **Workspace:** application settings and selected environment
- **Collection:** nested folders and saved requests
- **Request:** method, URL, parameters, headers, authentication, and body
- **Environment:** variables, including values marked as secret
- **History entry:** a bounded request/response summary
- **Sequence:** ordered references to saved requests plus step configuration
- **Run report:** step results, assertions, extracted variables, errors, and timing

Use versioned JSON files with atomic writes and bounded history/report retention. Planned categories include collections, environments, settings, history, and individual run reports.

Encrypt secret environment values with Electron `safeStorage`. Resolve secret values in the main process and redact them from history, reports, and logs. Add a database only if measured storage or query requirements justify one.

## 4. Core API client

### Request editor

Support:

- Standard HTTP methods
- URL and query-parameter editing
- Headers
- JSON, text, XML, URL-encoded, and multipart bodies
- No authentication, Basic authentication, Bearer tokens, and API keys
- `{{variable}}` interpolation
- Request cancellation and configurable timeouts

### Response viewer

Display:

- Status code and response time
- Headers and response size
- Pretty-printed JSON and raw response bodies
- Network, timeout, and request-validation errors

### Organization and history

- Create, edit, duplicate, delete, and organize collections, folders, and requests.
- Select an active environment and manage its variables.
- Record and search local request history.
- Avoid storing unredacted secrets in history.

## 5. Sequential API testing

A sequence will contain ordered references to saved requests. Editing a saved request therefore updates the definition used by future sequence runs.

### Step configuration

Each step may define:

- Response variable extraction from headers or JSON fields using simple dot paths
- Assertions against status codes, headers, and JSON fields
- JSON-field existence, equality, and containment checks

### Variable resolution

Resolve runtime values in a documented order:

1. Built-in request values
2. Selected environment variables
3. Sequence-run variables produced by earlier steps

Secrets must be resolved without exposing their plaintext values in reports.

### Execution behavior

- Execute steps strictly in order.
- Make extracted values available to later steps.
- Stop on the first failed assertion or request error.
- Allow users to cancel a run.
- Apply the configured timeout to each request.

### Reports

Persist and display:

- Overall passed/failed/cancelled status and total duration
- Timestamp and sequence identity
- Per-step request and response summaries
- Assertion and extraction results
- Failure or cancellation reasons

Custom JavaScript hooks, loops, conditions, data-driven runs, retries, parallel execution, and load testing are deferred.

## 6. OpenAPI and documentation

### Import

- Accept OpenAPI 3.x JSON and YAML files through a file picker.
- Convert operations into collections and requests.
- Map servers, paths, methods, parameters, headers, request bodies, and examples where available.
- Preserve the imported specification for documentation rendering.
- Show actionable validation errors for unsupported or malformed documents.

### Documentation

Provide a searchable local documentation view with:

- API and operation descriptions
- Paths and methods
- Parameters and request bodies
- Response schemas and examples

### Export

- Export saved collections as basic OpenAPI documents.
- Document that collection export is simplified and not a lossless round trip.
- Keep imported-spec documentation distinct from generated collection documentation.

## 7. Implementation phases

### Phase 1: Foundation and contracts — complete

- Scaffold the Electron, React, TypeScript, and Vite application.
- Configure the secure main/preload/renderer boundaries.
- Define domain models, IPC contracts, storage versions, assertions, and report schemas.
- Add a representative OpenAPI fixture and local HTTP test server for development verification.

### Phase 2: Local workspace — complete

- Implement atomic JSON storage and schema versioning.
- Build collection, folder, request, environment, and settings management.
- Add encrypted secret storage and redaction utilities.

### Phase 3: Request client — complete

- Implement the request editor and main-process HTTP engine.
- Add variable interpolation, cancellation, timeouts, and error handling.
- Build the response viewer and searchable history.

### Phase 4: Sequence runner and reports — complete

- Implement extraction, assertions, variable propagation, and ordered execution.
- Add stop-on-failure and cancellation behavior.
- Build run creation, persistent report history, and report-detail views.

### Phase 5: OpenAPI and documentation — complete

- Add OpenAPI JSON/YAML import and basic collection export.
- Build the searchable documentation browser.
- Validate import/export behavior against representative specifications.

### Phase 6: Verification and Windows distribution

- Complete validation, empty states, error states, and keyboard accessibility.
- Run automated tests, type-checking, and production builds.
- Configure Electron packaging and produce a Windows installer.
- Install and smoke-test the packaged application.

## 8. Verification strategy

### Unit tests

Cover:

- Variable interpolation and precedence
- Header and JSON-field extraction
- Every supported assertion
- Stop-on-failure behavior
- Secret redaction
- Atomic storage and schema-version handling
- OpenAPI conversion and malformed-input errors

### Integration tests

Use a local HTTP server to verify:

- Real HTTP requests and response parsing
- Authentication, headers, parameters, and supported body formats
- Timeouts, cancellation, redirects, and network failures
- Multi-step variable propagation and persisted reports
- OpenAPI file import and export

### End-to-end smoke workflow

1. Import an OpenAPI specification.
2. Select an environment.
3. Send a request and inspect its response.
4. Save the request to a collection.
5. Create a sequence with extraction and assertions.
6. Run the sequence and verify stop-on-failure behavior.
7. Open the persisted run report.
8. Browse the generated documentation.
9. Export a collection as OpenAPI.

The release is ready only after type-checking, automated tests, production build, and packaged Windows smoke tests pass.

## 9. Initial exclusions

The following are intentionally outside the first release:

- Accounts, cloud synchronization, and team workspaces
- Shared permissions and remote collaboration
- Arbitrary pre-request or post-response JavaScript
- Load and performance testing
- Hosted mocks, monitoring, and governance
- Specialized WebSocket and gRPC clients
- macOS and Linux installer verification

Keep the implementation cross-platform where practical, but treat Windows as the only verified initial target.
