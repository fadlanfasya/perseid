import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { parseCliArgs } from '../src/cli/runner'
import { JSON_RPC_ERRORS, type JsonRpcSuccessResponse } from '../src/mcp/protocol'
import { createPerseidMcpServer, runMcpServer } from '../src/mcp/server'
import { REDACTED_VALUE, type SecretCipher } from '../src/main/secrets'
import { WorkspaceStore } from '../src/main/workspace-store'
import { buildMcpClientConfig, collectSecretKeysForEnvironment } from '../src/shared/mcp-config'
import { createEmptyWorkspace } from '../src/shared/storage'
import { startTestServer, type TestApi } from './support/test-server'

const testRoot = resolve(process.cwd(), '.test-data-mcp')

const testCipher: SecretCipher = {
  encrypt: (value) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
  decrypt: (value) => Buffer.from(value.replace(/^enc:/, ''), 'base64').toString('utf8')
}

async function callTool<T = Record<string, unknown>>(
  server: ReturnType<typeof createPerseidMcpServer>,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; data: T; rawText: string }> {
  const response = await server.handleMessage({
    jsonrpc: '2.0',
    id: randomUUID(),
    method: 'tools/call',
    params: { name, arguments: args }
  })
  expect(response).not.toBeNull()
  expect('result' in response!).toBe(true)
  const result = (response as JsonRpcSuccessResponse).result as {
    content: Array<{ type: 'text'; text: string }>
    structuredContent?: T
    isError?: boolean
  }
  const rawText = result.content[0]?.text ?? ''
  const data = (result.structuredContent ?? (result.isError ? ({ error: rawText } as T) : (JSON.parse(rawText) as T)))
  return { isError: Boolean(result.isError), data, rawText }
}

describe('Perseid MCP server', () => {
  let api: TestApi
  let dir: string
  let workspacePath: string

  beforeAll(async () => {
    api = await startTestServer()
  })

  afterAll(async () => {
    await api.close()
    await rm(testRoot, { recursive: true, force: true })
  })

  beforeEach(async () => {
    dir = join(testRoot, randomUUID())
    await mkdir(dir, { recursive: true })
    workspacePath = join(dir, 'workspace.json')
  })

  it('parses the "perseid mcp" CLI command and flags', () => {
    const parsed = parseCliArgs([
      'mcp',
      '--workspace',
      './custom.json',
      '--env',
      'Staging',
      '--proxy',
      'http://127.0.0.1:8080',
      '--insecure'
    ])
    expect(parsed.command).toBe('mcp')
    expect(parsed.workspacePath).toBe('./custom.json')
    expect(parsed.env).toBe('Staging')
    expect(parsed.proxyUrl).toBe('http://127.0.0.1:8080')
    expect(parsed.insecure).toBe(true)
  })

  it('speaks JSON-RPC 2.0 MCP over stdio streams (initialize, ping, notifications, tools/list, resources)', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    let rawOutput = ''
    output.on('data', (chunk) => {
      rawOutput += chunk.toString('utf8')
    })

    const done = runMcpServer({ workspacePath }, { input, output })

    input.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' }
        }
      })}\n`
    )
    // Notification must not produce a response frame.
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\r\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/list' })}\n`)
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'perseid://workspace' } })}\n`)
    input.write('not-valid-json\n')
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'unknown/method' })}\n`)
    input.end()

    const exitCode = await done
    expect(exitCode).toBe(0)

    const frames = rawOutput
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>)

    // 7 frames expected: id 1, id 2, id 3, id 4, id 5, parse error, id 6 (no frame for notification)
    expect(frames).toHaveLength(7)

    const initResult = frames[0].result as { protocolVersion: string; serverInfo: { name: string } }
    expect(initResult.protocolVersion).toBe('2025-03-26')
    expect(initResult.serverInfo.name).toBe('perseid')

    expect(frames[1]).toEqual({ jsonrpc: '2.0', id: 2, result: {} })

    const toolsList = (frames[2].result as { tools: Array<{ name: string }> }).tools
    expect(toolsList.map((t) => t.name)).toContain('send_saved_request')
    expect(toolsList.map((t) => t.name)).toContain('run_sequence')
    expect(toolsList.map((t) => t.name)).toContain('import_collection')

    const resourcesList = (frames[3].result as { resources: Array<{ uri: string }> }).resources
    expect(resourcesList.map((r) => r.uri)).toContain('perseid://workspace')

    const resourceRead = frames[4].result as { contents: Array<{ uri: string; text: string }> }
    expect(resourceRead.contents[0].uri).toBe('perseid://workspace')
    expect(JSON.parse(resourceRead.contents[0].text)).toEqual(createEmptyWorkspace())

    expect((frames[5].error as { code: number }).code).toBe(JSON_RPC_ERRORS.PARSE_ERROR)
    expect((frames[6].error as { code: number }).code).toBe(JSON_RPC_ERRORS.METHOD_NOT_FOUND)
  })

  it('preserves existing OS-encrypted secrets on disk when mutating environments and collections', async () => {
    const electronStore = new WorkspaceStore(workspacePath, testCipher)
    const initial = createEmptyWorkspace()
    const envId = randomUUID()
    const secretVarId = randomUUID()
    initial.environments.push({
      id: envId,
      name: 'Local',
      variables: [
        { id: randomUUID(), key: 'baseUrl', value: api.baseUrl, enabled: true, secret: false },
        { id: secretVarId, key: 'API_TOKEN', value: '', enabled: true, secret: true }
      ]
    })
    initial.settings.activeEnvironmentId = envId
    await electronStore.save({ ...initial, secretChanges: { [secretVarId]: 'super-secret-value-123' } })

    const server = createPerseidMcpServer({
      workspacePath,
      env: { PERSEID_VAR_API_TOKEN: 'runtime-token-xyz' }
    })

    // 1. Secret value must never leak in list_environments, only status flags.
    const envsRes = await callTool<{ environments: Array<{ variables: Array<Record<string, unknown>> }> }>(
      server,
      'list_environments'
    )
    expect(envsRes.isError).toBe(false)
    const tokenMeta = envsRes.data.environments[0].variables.find((v) => v.key === 'API_TOKEN')
    expect(tokenMeta).toMatchObject({
      key: 'API_TOKEN',
      secret: true,
      hasStoredSecret: true,
      hasRuntimeOverride: true
    })
    expect(envsRes.rawText).not.toContain('super-secret-value-123')
    expect(envsRes.rawText).not.toContain('runtime-token-xyz')

    // 2. Reject setting a plaintext value onto a secret variable.
    const blocked = await callTool(server, 'upsert_environment', {
      environment: 'Local',
      set: { API_TOKEN: 'plaintext-leak' }
    })
    expect(blocked.isError).toBe(true)
    expect(blocked.rawText).toContain('marked secret')

    // 3. Updating non-secret variables preserves the encrypted ciphertext untouched.
    const updated = await callTool(server, 'upsert_environment', {
      environment: 'Local',
      set: { team: 'perseid' }
    })
    expect(updated.isError).toBe(false)

    const diskRaw = await readFile(workspacePath, 'utf8')
    expect(diskRaw).toContain(`enc:${Buffer.from('super-secret-value-123', 'utf8').toString('base64')}`)
    expect(diskRaw).toContain('"team"')
  })

  it('creates, updates, queries, exports snippets, and executes saved & ad-hoc HTTP requests with redaction', async () => {
    const server = createPerseidMcpServer({
      workspacePath,
      env: { PERSEID_VAR_BEARER_TOKEN: 'mcp-secret-token-999' }
    })

    // Create environment with baseUrl + secret placeholder
    const envRes = await callTool<{ environment: { id: string } }>(server, 'upsert_environment', {
      environment: 'Fixture',
      set: { baseUrl: api.baseUrl },
      variables: [{ key: 'BEARER_TOKEN', secret: true }],
      setActive: true
    })
    expect(envRes.isError).toBe(false)

    // Create collection with inherited header (X-Test is echoed by the fixture /api/echo endpoint)
    const colRes = await callTool<{ collection: { id: string } }>(server, 'create_collection', {
      name: 'Fixture API',
      headers: { 'X-Test': 'from-collection' }
    })
    expect(colRes.isError).toBe(false)

    // Save request inside a nested folder with Bearer auth referencing secret key & postResponse script
    const reqRes = await callTool<{ request: { id: string } }>(server, 'save_request', {
      collection: 'Fixture API',
      folderPath: 'Diagnostics/Echo',
      name: 'Echo Authenticated',
      method: 'POST',
      url: '{{baseUrl}}/api/echo',
      query: { mode: 'mcp' },
      headers: { 'X-Custom': 'hello' },
      auth: { type: 'bearer', tokenSecretId: 'BEARER_TOKEN' },
      body: { message: 'ping' },
      scripts: {
        postResponse: 'pm.environment.set("lastStatus", String(pm.response.code));'
      }
    })
    expect(reqRes.isError).toBe(false)
    const requestId = reqRes.data.request.id

    // Verify list_requests and get_request inheritance metadata
    const listRes = await callTool<{ count: number; requests: Array<{ id: string; folderPath: string[] }> }>(
      server,
      'list_requests',
      { collection: 'Fixture API', method: 'POST', search: 'echo' }
    )
    expect(listRes.data.count).toBe(1)
    expect(listRes.data.requests[0].folderPath).toEqual(['Diagnostics', 'Echo'])

    const getRes = await callTool<{ inheritedHeaders: Array<{ key: string }> }>(server, 'get_request', {
      request: requestId
    })
    expect(getRes.data.inheritedHeaders.some((h) => h.key === 'X-Test')).toBe(true)

    // Export cURL snippet (secrets must stay placeholders)
    const snippetRes = await callTool<{ code: string }>(server, 'export_request_snippet', {
      request: requestId,
      language: 'curl',
      resolveVariables: true
    })
    expect(snippetRes.isError).toBe(false)
    expect(snippetRes.data.code).toContain('X-Test')
    expect(snippetRes.data.code).toContain('{{BEARER_TOKEN}}')
    expect(snippetRes.data.code).not.toContain('mcp-secret-token-999')

    // Execute saved request against live test server
    const execRes = await callTool<{
      response: { status: number; bodyPreview: string }
      workspaceUpdated?: boolean
    }>(server, 'send_saved_request', {
      request: 'Echo Authenticated'
    })
    expect(execRes.isError).toBe(false)
    expect(execRes.data.response.status).toBe(200)
    // Echo server returns received headers, including Authorization — must be redacted!
    expect(execRes.rawText).not.toContain('mcp-secret-token-999')
    expect(execRes.data.response.bodyPreview).toContain(REDACTED_VALUE)
    expect(execRes.data.response.bodyPreview).toContain('from-collection')
    expect(execRes.data.workspaceUpdated).toBe(true)

    // Verify post-response script updated non-secret env variable in workspace
    const envsAfter = await callTool<{ environments: Array<{ variables: Array<{ key: string; value?: string }> }> }>(
      server,
      'list_environments'
    )
    const lastStatus = envsAfter.data.environments[0].variables.find((v) => v.key === 'lastStatus')
    expect(lastStatus?.value).toBe('200')

    // Verify history persisted and stays redacted
    const histRes = await callTool<{ count: number; entries: Array<{ request: { name: string } }> }>(
      server,
      'get_history',
      { limit: 5 }
    )
    expect(histRes.data.count).toBe(1)
    expect(histRes.data.entries[0].request.name).toBe('Echo Authenticated')
    expect(histRes.rawText).not.toContain('mcp-secret-token-999')

    // Ad-hoc HTTP request
    const adHocRes = await callTool<{ response: { status: number; bodyPreview: string } }>(
      server,
      'send_http_request',
      {
        method: 'GET',
        url: '{{baseUrl}}/api/health'
      }
    )
    expect(adHocRes.isError).toBe(false)
    expect(adHocRes.data.response.status).toBe(200)
    expect(JSON.parse(adHocRes.data.response.bodyPreview)).toEqual({ status: 'ok' })
  })

  it('builds, runs, and reports multi-step sequences with extractions and assertions', async () => {
    const server = createPerseidMcpServer({ workspacePath })

    await callTool(server, 'upsert_environment', {
      environment: 'Local',
      set: { baseUrl: api.baseUrl },
      setActive: true
    })

    const createUserReq = await callTool<{ request: { id: string } }>(server, 'save_request', {
      collection: 'Users',
      name: 'Create User',
      method: 'POST',
      url: '{{baseUrl}}/api/users',
      body: { name: 'Grace Hopper', email: 'grace@example.test' }
    })
    const getUserReq = await callTool<{ request: { id: string } }>(server, 'save_request', {
      collection: 'Users',
      name: 'Get User',
      method: 'GET',
      url: '{{baseUrl}}/api/users/{{createdUserId}}'
    })

    const seqRes = await callTool<{ sequence: { id: string } }>(server, 'save_sequence', {
      name: 'Create and Verify User',
      steps: [
        {
          requestId: createUserReq.data.request.id,
          extractions: [{ variable: 'createdUserId', path: 'id', source: 'json' }],
          assertions: [{ source: 'status', operator: 'equals', expected: 201 }]
        },
        {
          requestId: getUserReq.data.request.id,
          assertions: [
            { source: 'status', operator: 'equals', expected: 200 },
            { source: 'json', path: 'name', operator: 'equals', expected: 'Grace Hopper' }
          ]
        }
      ]
    })
    expect(seqRes.isError).toBe(false)

    const runRes = await callTool<{ status: string; passedSteps: number; totalSteps: number }>(
      server,
      'run_sequence',
      { sequence: 'Create and Verify User' }
    )
    expect(runRes.isError).toBe(false)
    expect(runRes.data.status).toBe('passed')
    expect(runRes.data.passedSteps).toBe(2)
    expect(runRes.data.totalSteps).toBe(2)

    // Verify markdown and junit report retrieval
    const mdReports = await callTool<{ count: number; reports: Array<{ markdown: string }> }>(
      server,
      'get_run_reports',
      { sequence: 'Create and Verify User', format: 'markdown' }
    )
    expect(mdReports.data.count).toBe(1)
    expect(mdReports.data.reports[0].markdown).toContain('Create and Verify User')

    const junitReports = await callTool<{ count: number; reports: Array<{ junitXml: string }> }>(
      server,
      'get_run_reports',
      { sequence: 'Create and Verify User', format: 'junit' }
    )
    expect(junitReports.data.reports[0].junitXml).toContain('<testsuite')

    // Clean up sequence
    const delSeq = await callTool<{ deleted: boolean }>(server, 'delete_sequence', {
      sequence: seqRes.data.sequence.id
    })
    expect(delSeq.data.deleted).toBe(true)
  })

  it('imports collections from OpenAPI files and inline cURL commands', async () => {
    const server = createPerseidMcpServer({ workspacePath })

    // Dry-run OpenAPI import from fixtures/openapi.json
    const dryRun = await callTool<{ saved: boolean; format: string; requestCount: number }>(
      server,
      'import_collection',
      {
        filePath: resolve(process.cwd(), 'fixtures/openapi.json'),
        dryRun: true
      }
    )
    expect(dryRun.isError).toBe(false)
    expect(dryRun.data.saved).toBe(false)
    expect(dryRun.data.format).toBe('openapi')
    expect(dryRun.data.requestCount).toBeGreaterThan(0)

    // Persist cURL import
    const curlImport = await callTool<{ saved: boolean; format: string; requestCount: number }>(
      server,
      'import_collection',
      {
        content: 'curl -X POST https://api.example.test/items -H "Content-Type: application/json" -d \'{"title":"demo"}\'',
        nameOverride: 'cURL Imports'
      }
    )
    expect(curlImport.isError).toBe(false)
    expect(curlImport.data.saved).toBe(true)
    expect(curlImport.data.format).toBe('curl')
    expect(curlImport.data.requestCount).toBe(1)

    const summary = await callTool<{ collections: Array<{ name: string }> }>(server, 'get_workspace_summary')
    expect(summary.data.collections.map((c) => c.name)).toEqual(['cURL Imports'])
  })

  it('generates standard JSON, VS Code JSON, and Claude Code CLI MCP client configs with secret placeholders', () => {
    const secretKeys = collectSecretKeysForEnvironment(
      [
        {
          id: 'env-1',
          name: 'Staging',
          variables: [
            { id: 'v1', key: 'baseUrl', value: 'https://staging.example.test', enabled: true, secret: false },
            { id: 'v2', key: 'API_TOKEN', value: '', enabled: true, secret: true },
            { id: 'v3', key: 'DISABLED_KEY', value: '', enabled: false, secret: true }
          ]
        }
      ],
      null,
      'env-1'
    )
    expect(secretKeys).toEqual(['API_TOKEN'])

    const standard = JSON.parse(
      buildMcpClientConfig('standard', {
        cliScriptPath: 'D:\\Personal\\Perseid\\perseid\\out\\cli\\index.cjs',
        workspacePath: 'C:\\Users\\demo\\AppData\\Roaming\\Perseid\\workspace.json',
        environmentName: 'Staging',
        allowInsecureTls: true,
        secretKeys
      })
    ) as { mcpServers: { perseid: { command: string; args: string[]; env: Record<string, string> } } }

    expect(standard.mcpServers.perseid.command).toBe('node')
    expect(standard.mcpServers.perseid.args).toEqual([
      'D:/Personal/Perseid/perseid/out/cli/index.cjs',
      'mcp',
      '--workspace',
      'C:/Users/demo/AppData/Roaming/Perseid/workspace.json',
      '--env',
      'Staging',
      '--insecure'
    ])
    expect(standard.mcpServers.perseid.env).toEqual({
      PERSEID_VAR_API_TOKEN: '<your-api-token>'
    })

    const vscode = JSON.parse(
      buildMcpClientConfig('vscode', {
        cliScriptPath: 'D:/Perseid/out/cli/index.cjs',
        workspacePath: 'D:/Perseid/workspace.json',
        includeWorkspaceArg: false
      })
    ) as { servers: { perseid: { type: string; args: string[] } } }
    expect(vscode.servers.perseid.type).toBe('stdio')
    expect(vscode.servers.perseid.args).toEqual(['D:/Perseid/out/cli/index.cjs', 'mcp'])

    const claudeCli = buildMcpClientConfig('claude-cli', {
      cliScriptPath: 'D:/Perseid/out/cli/index.cjs',
      workspacePath: 'D:/Perseid/workspace.json',
      environmentName: 'My Staging',
      secretKeys
    })
    expect(claudeCli).toContain('claude mcp add -e "PERSEID_VAR_API_TOKEN=<your-api-token>" perseid -- node')
    expect(claudeCli).toContain('--env "My Staging"')
  })
})
