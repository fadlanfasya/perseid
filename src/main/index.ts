import { spawn } from 'node:child_process'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from 'electron'
import { CookieJar } from './cookie-jar'
import { createElectronSecretCipher } from './electron-secrets'
import { detectMimeType, formatBase64Preview, readFileEncoded } from './file-encoding'
import {
  FolderWorkspaceStore,
  inspectGitFolder,
  vaultDirectoryForFolder,
  writeFolderWorkspace
} from './folder-workspace'
import { executeHttpRequest } from './http-engine'
import { RealtimeManager } from './realtime-client'
import { runRequestScript } from './script-runner'
import { executeSequence } from './sequence-runner'
import { WorkspaceStore } from './workspace-store'
import { DEFAULT_PROTOCOL_VERSION } from '../mcp/protocol'
import { createPerseidMcpServer } from '../mcp/server'
import {
  validateExecuteRequestInput,
  validateExecuteSequenceInput,
  validateSequencePromptResponse
} from './workspace-validation'
import { resolveEffectiveRequest } from '../shared/inheritance'
import {
  IPC_CHANNELS,
  type AppInfo,
  type EncodeFileInput,
  type EncodeFileResult,
  type ExecuteRequestResult,
  type McpServerInfoSnapshot,
  type McpServerTestResult,
  type PickFileInput,
  type PickedFileResult,
  type PickWorkspaceFolderResult,
  type RealtimeConnectInput,
  type RealtimeSendInput,
  type ScriptExecutionSummary,
  type SequencePromptRequest,
  type SequencePromptResponse,
  type SwitchWorkspaceStorageInput,
  type WorkspaceReloadResult,
  type WorkspaceStorageInfo
} from '../shared/ipc'
import type { Collection } from '../shared/domain'
import { createEmptyWorkspace } from '../shared/storage'
import type { RunReport } from '../shared/testing'
import { parseOpenApi, openApiToCollection } from '../shared/openapi'

let mainWindow: BrowserWindow | null = null
let trustedRendererUrl = ''

function isTrustedUrl(url: string): boolean {
  try {
    const actual = new URL(url)
    const expected = new URL(trustedRendererUrl)
    if (expected.protocol === 'file:') {
      return actual.protocol === 'file:' && actual.pathname === expected.pathname
    }
    return actual.origin === expected.origin && actual.pathname === expected.pathname
  } catch {
    return false
  }
}

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  if (
    event.sender !== mainWindow?.webContents ||
    !event.senderFrame ||
    event.senderFrame !== event.sender.mainFrame ||
    !isTrustedUrl(event.senderFrame.url)
  ) {
    throw new Error('Rejected IPC call from an untrusted renderer.')
  }
}

function resolveAppIconPath(): string | undefined {
  const filename = process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  const candidates = [
    join(__dirname, '../../resources', filename),
    join(process.resourcesPath, filename),
    join(__dirname, '../../resources/icon.png'),
    join(process.resourcesPath, 'icon.png')
  ]
  return candidates.find((candidate) => existsSync(candidate))
}

function resolveCliScriptPath(): { path: string; exists: boolean } {
  const candidates = [
    join(process.resourcesPath, 'app.asar.unpacked', 'out', 'cli', 'index.cjs'),
    join(__dirname, '../cli/index.cjs'),
    join(app.getAppPath(), 'out', 'cli', 'index.cjs')
  ]
  const found = candidates.find((candidate) => !candidate.includes('.asar\\') && !candidate.includes('.asar/') && existsSync(candidate))
  if (found) return { path: found, exists: true }
  const fallback = join(app.getAppPath(), 'out', 'cli', 'index.cjs')
  return { path: fallback, exists: existsSync(fallback) }
}

function runMcpStdioHealthCheck(cliScriptPath: string, workspacePath: string): Promise<McpServerTestResult> {
  const started = Date.now()
  return new Promise((resolve) => {
    const child = spawn('node', [cliScriptPath, 'mcp', '--workspace', workspacePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })

    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (result: McpServerTestResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // Ignore cleanup errors
      }
      finish({
        ok: false,
        durationMs: Date.now() - started,
        error: 'Timed out waiting for MCP server stdio handshake (5 s).'
      })
    }, 5_000)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      finish({
        ok: false,
        durationMs: Date.now() - started,
        error: `Failed to launch "node": ${error.message}`
      })
    })
    child.on('close', (code) => {
      const durationMs = Date.now() - started
      if (code !== 0) {
        finish({
          ok: false,
          durationMs,
          error: stderr.trim() || `MCP server exited with code ${String(code)}.`
        })
        return
      }
      try {
        const frames = stdout
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } })
        const initFrame = frames.find((f) => f.id === 1)?.result as
          | { protocolVersion?: string; serverInfo?: { name?: string; version?: string } }
          | undefined
        const toolsFrame = frames.find((f) => f.id === 2)?.result as { tools?: unknown[] } | undefined
        const resourcesFrame = frames.find((f) => f.id === 3)?.result as { resources?: unknown[] } | undefined

        if (!initFrame || !toolsFrame || !resourcesFrame) {
          finish({
            ok: false,
            durationMs,
            error: 'Incomplete JSON-RPC handshake response from MCP server.'
          })
          return
        }

        finish({
          ok: true,
          durationMs,
          protocolVersion: initFrame.protocolVersion,
          serverName: initFrame.serverInfo?.name,
          serverVersion: initFrame.serverInfo?.version,
          toolCount: Array.isArray(toolsFrame.tools) ? toolsFrame.tools.length : 0,
          resourceCount: Array.isArray(resourcesFrame.resources) ? resourcesFrame.resources.length : 0
        })
      } catch (error) {
        finish({
          ok: false,
          durationMs,
          error: `Invalid JSON-RPC output from MCP server: ${error instanceof Error ? error.message : String(error)}`
        })
      }
    })

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: DEFAULT_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'perseid-app-check', version: app.getVersion() }
        }
      })}\n`
    )
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/list' })}\n`)
    child.stdin.end()
  })
}

function createWindow(): BrowserWindow {
  const icon = resolveAppIconPath()
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1080,
    minHeight: 700,
    show: false,
    backgroundColor: '#0f1218',
    title: 'Perseid',
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true
    }
  })
  window.setMenuBarVisibility(false)
  mainWindow = window

  window.once('ready-to-show', () => window.show())
  window.webContents.on('will-navigate', (event, url) => {
    if (!isTrustedUrl(url)) event.preventDefault()
  })
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void window.loadFile(join(__dirname, '../renderer/index.html'))
  }
  return window
}

app.setName('Perseid')

void app.whenReady().then(async () => {
  const userDataDir = app.getPath('userData')
  const localWorkspacePath = join(userDataDir, 'workspace.json')
  const appConfigPath = join(userDataDir, 'app-config.json')
  const secretCipher = createElectronSecretCipher()
  const localStore = new WorkspaceStore(localWorkspacePath, secretCipher)

  interface AppStorageConfig {
    mode: 'local' | 'folder'
    folderPath?: string
    recentFolders: string[]
  }

  let appConfig: AppStorageConfig = { mode: 'local', recentFolders: [] }
  try {
    const rawConfig = await readFile(appConfigPath, 'utf8')
    const parsed = JSON.parse(rawConfig) as Partial<AppStorageConfig>
    appConfig = {
      mode: parsed.mode === 'folder' && typeof parsed.folderPath === 'string' && existsSync(parsed.folderPath)
        ? 'folder'
        : 'local',
      ...(parsed.mode === 'folder' && typeof parsed.folderPath === 'string' && existsSync(parsed.folderPath)
        ? { folderPath: resolve(parsed.folderPath) }
        : {}),
      recentFolders: Array.isArray(parsed.recentFolders)
        ? parsed.recentFolders.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).slice(0, 8)
        : []
    }
  } catch {
    appConfig = { mode: 'local', recentFolders: [] }
  }

  const persistAppConfig = async () => {
    await writeFile(appConfigPath, `${JSON.stringify(appConfig, null, 2)}\n`, 'utf8')
  }

  let workspaceStore: WorkspaceStore | FolderWorkspaceStore =
    appConfig.mode === 'folder' && appConfig.folderPath
      ? new FolderWorkspaceStore(
          appConfig.folderPath,
          vaultDirectoryForFolder(userDataDir, appConfig.folderPath),
          secretCipher
        )
      : localStore

  const buildStorageInfo = async (): Promise<WorkspaceStorageInfo> => {
    if (workspaceStore instanceof FolderWorkspaceStore) {
      const inspection = await inspectGitFolder(workspaceStore.folderPath)
      return {
        mode: 'folder',
        path: workspaceStore.folderPath,
        folderPath: workspaceStore.folderPath,
        recentFolders: appConfig.recentFolders,
        isGitRepo: inspection.isGitRepo,
        ...(inspection.branch ? { gitBranch: inspection.branch } : {}),
        ...(inspection.changedFiles !== undefined ? { gitChangedFiles: inspection.changedFiles } : {})
      }
    }
    return {
      mode: 'local',
      path: localWorkspacePath,
      recentFolders: appConfig.recentFolders
    }
  }

  const activeWorkspacePath = (): string =>
    workspaceStore instanceof FolderWorkspaceStore ? workspaceStore.folderPath : localWorkspacePath
  const activeRequests = new Map<string, AbortController>()
  const pendingPrompts = new Map<string, (response: SequencePromptResponse) => void>()
  const cookieJar = new CookieJar()
  const realtimeManager = new RealtimeManager()
  app.on('before-quit', () => realtimeManager.disconnectAll())
  const rendererFile = join(__dirname, '../renderer/index.html')
  trustedRendererUrl = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(rendererFile).href

  ipcMain.handle(IPC_CHANNELS.getAppInfo, (event): AppInfo => {
    assertTrustedSender(event)
    return {
      name: 'Perseid',
      version: app.getVersion(),
      platform: process.platform
    }
  })
  ipcMain.handle(IPC_CHANNELS.getWorkspace, (event) => {
    assertTrustedSender(event)
    return workspaceStore.load()
  })
  ipcMain.handle(IPC_CHANNELS.saveWorkspace, (event, input: unknown) => {
    assertTrustedSender(event)
    return workspaceStore.save(input)
  })
  ipcMain.handle(IPC_CHANNELS.executeRequest, async (event, input: unknown): Promise<ExecuteRequestResult> => {
    assertTrustedSender(event)
    validateExecuteRequestInput(input)
    if (activeRequests.has(input.runId)) {
      throw new Error('A request with this run ID is already active.')
    }

    const controller = new AbortController()
    const startedAt = new Date().toISOString()
    activeRequests.set(input.runId, controller)
    try {
      const workspace = await workspaceStore.load()
      const withNetworkSettings = (base: Awaited<ReturnType<typeof workspaceStore.getRuntimeEnvironment>>) => ({
        ...base,
        cookieJar: workspace.settings.enableCookieJar === false ? undefined : cookieJar,
        allowInsecureTls: workspace.settings.allowInsecureTls === true,
        proxyUrl: workspace.settings.proxyUrl?.trim() || undefined
      })
      let runtime = withNetworkSettings(await workspaceStore.getRuntimeEnvironment())
      const effectiveRequest = resolveEffectiveRequest(input.request, workspace.collections).effectiveRequest
      const scriptResult: ScriptExecutionSummary = {}
      const extraSecrets = new Set<string>(runtime.secretValues)
      let workspaceUpdated = false
      let updatedEnvironmentName: string | undefined

      const preCode = input.request.scripts?.preRequest?.trim()
      if (preCode) {
        const preOut = runRequestScript({
          phase: 'preRequest',
          code: preCode,
          request: effectiveRequest,
          variables: runtime.variables,
          secretKeys: runtime.secretKeys,
          existingSecretValues: extraSecrets
        })
        scriptResult.preRequest = preOut.result
        preOut.secretValues.forEach((value) => extraSecrets.add(value))
        if (preOut.mutations.length > 0) {
          try {
            const applied = await workspaceStore.applyEnvironmentMutations(preOut.mutations)
            if (applied.changed) {
              workspaceUpdated = true
              updatedEnvironmentName = applied.environmentName
              runtime = withNetworkSettings(await workspaceStore.getRuntimeEnvironment())
              runtime.secretValues.forEach((value) => extraSecrets.add(value))
            }
          } catch (mutationError) {
            scriptResult.preRequest.error = mutationError instanceof Error
              ? mutationError.message
              : 'Failed to save environment variables.'
          }
        }
      }

      const result = await executeHttpRequest(effectiveRequest, runtime, controller.signal)
      result.redactionValues.forEach((value) => extraSecrets.add(value))

      const postCode = input.request.scripts?.postResponse?.trim()
      if (postCode && !result.cancelled) {
        const postOut = runRequestScript({
          phase: 'postResponse',
          code: postCode,
          request: effectiveRequest,
          response: result.response,
          variables: runtime.variables,
          secretKeys: runtime.secretKeys,
          existingSecretValues: extraSecrets
        })
        scriptResult.postResponse = postOut.result
        postOut.secretValues.forEach((value) => extraSecrets.add(value))
        if (postOut.mutations.length > 0) {
          try {
            const applied = await workspaceStore.applyEnvironmentMutations(postOut.mutations)
            if (applied.changed) {
              workspaceUpdated = true
              updatedEnvironmentName = applied.environmentName
            }
          } catch (mutationError) {
            scriptResult.postResponse.error = mutationError instanceof Error
              ? mutationError.message
              : 'Failed to save environment variables.'
          }
        }
      }

      let historyError: string | undefined
      try {
        await workspaceStore.appendHistory({
          id: input.runId,
          request: input.request,
          response: result.response,
          startedAt
        }, runtime.historyLimit, extraSecrets)
      } catch (error) {
        historyError = error instanceof Error ? error.message : 'Unable to persist request history.'
      }

      const hasScriptResult = Boolean(scriptResult.preRequest || scriptResult.postResponse)
      return {
        runId: input.runId,
        startedAt,
        response: result.response,
        cancelled: result.cancelled,
        ...(historyError ? { historyError } : {}),
        ...(hasScriptResult ? { scriptResult } : {}),
        ...(workspaceUpdated ? { workspaceUpdated: true } : {}),
        ...(updatedEnvironmentName ? { updatedEnvironmentName } : {})
      }
    } finally {
      activeRequests.delete(input.runId)
    }
  })
  ipcMain.handle(IPC_CHANNELS.cancelRequest, (event, runId: unknown): boolean => {
    assertTrustedSender(event)
    if (typeof runId !== 'string' || runId.length === 0 || runId.length > 128) return false
    const controller = activeRequests.get(runId)
    if (!controller) return false
    controller.abort()
    for (const [key, resolvePrompt] of pendingPrompts.entries()) {
      if (key.startsWith(`${runId}:`)) {
        pendingPrompts.delete(key)
        resolvePrompt({ runId, stepId: key.slice(runId.length + 1), cancelled: true, values: {} })
      }
    }
    return true
  })
  ipcMain.handle(IPC_CHANNELS.submitSequencePrompt, (event, input: unknown): boolean => {
    assertTrustedSender(event)
    validateSequencePromptResponse(input)
    const key = `${input.runId}:${input.stepId}`
    const resolvePrompt = pendingPrompts.get(key)
    if (!resolvePrompt) return false
    pendingPrompts.delete(key)
    resolvePrompt(input)
    return true
  })
  ipcMain.handle(IPC_CHANNELS.getHistory, (event) => {
    assertTrustedSender(event)
    return workspaceStore.getHistory()
  })
  ipcMain.handle(IPC_CHANNELS.clearHistory, (event) => {
    assertTrustedSender(event)
    return workspaceStore.clearHistory()
  })
  ipcMain.handle(IPC_CHANNELS.getCookies, (event) => {
    assertTrustedSender(event)
    return cookieJar.listCookies()
  })
  ipcMain.handle(IPC_CHANNELS.clearCookies, (event) => {
    assertTrustedSender(event)
    cookieJar.clear()
  })
  ipcMain.handle(IPC_CHANNELS.realtimeConnect, (event, input: unknown): boolean => {
    assertTrustedSender(event)
    if (typeof input !== 'object' || input === null) throw new Error('Invalid realtime connect payload.')
    const req = input as RealtimeConnectInput
    if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) throw new Error('Missing sessionId.')
    if (req.protocol !== 'ws' && req.protocol !== 'sse') throw new Error('Unsupported protocol.')
    if (typeof req.url !== 'string' || !req.url.trim()) throw new Error('Missing endpoint URL.')
    realtimeManager.connect(req, (streamEvent) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send(IPC_CHANNELS.realtimeEvent, streamEvent)
      }
    })
    return true
  })
  ipcMain.handle(IPC_CHANNELS.realtimeSend, (event, input: unknown): boolean => {
    assertTrustedSender(event)
    if (typeof input !== 'object' || input === null) return false
    const req = input as RealtimeSendInput
    if (typeof req.sessionId !== 'string' || typeof req.payload !== 'string') return false
    return realtimeManager.send(req.sessionId, req.payload)
  })
  ipcMain.handle(IPC_CHANNELS.realtimeDisconnect, (event, sessionId: unknown): boolean => {
    assertTrustedSender(event)
    if (typeof sessionId !== 'string' || !sessionId.trim()) return false
    return realtimeManager.disconnect(sessionId)
  })
  ipcMain.handle(IPC_CHANNELS.executeSequence, async (event, input: unknown): Promise<RunReport> => {
    assertTrustedSender(event)
    validateExecuteSequenceInput(input)
    if (activeRequests.has(input.runId)) {
      throw new Error('A run with this ID is already active.')
    }

    const controller = new AbortController()
    activeRequests.set(input.runId, controller)
    try {
      const workspace = await workspaceStore.load()
      const sequence = workspace.sequences.find((entry) => entry.id === input.sequenceId)
      if (!sequence) throw new Error('The selected sequence could not be found.')
      const baseRuntime = await workspaceStore.getRuntimeEnvironment()
      const runtime = {
        ...baseRuntime,
        cookieJar: workspace.settings.enableCookieJar === false ? undefined : cookieJar,
        allowInsecureTls: workspace.settings.allowInsecureTls === true,
        proxyUrl: workspace.settings.proxyUrl?.trim() || undefined
      }
      const report = await executeSequence({
        runId: input.runId,
        sequence,
        collections: workspace.collections,
        runtime,
        ...(input.dataRows ? { dataRows: input.dataRows } : {}),
        signal: controller.signal,
        onRequestComplete: async (entry, secrets) => {
          await workspaceStore.appendHistory(entry, runtime.historyLimit, secrets)
        },
        onStepProgress: (progress) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send(IPC_CHANNELS.sequenceProgress, progress)
          }
        },
        onPromptInput: (promptRequest: SequencePromptRequest) =>
          new Promise<SequencePromptResponse | null>((resolve) => {
            if (controller.signal.aborted) {
              resolve(null)
              return
            }
            const key = `${promptRequest.runId}:${promptRequest.stepId}`
            const onAbort = () => {
              pendingPrompts.delete(key)
              resolve(null)
            }
            controller.signal.addEventListener('abort', onAbort, { once: true })
            pendingPrompts.set(key, (response) => {
              controller.signal.removeEventListener('abort', onAbort)
              resolve(response)
            })
            event.sender.send(IPC_CHANNELS.sequencePrompt, promptRequest)
          })
      })

      try {
        await workspaceStore.appendRunReport(report, workspace.settings.reportRetention, runtime.secretValues)
      } catch (error) {
        report.persistenceError = error instanceof Error ? error.message : 'Unable to persist the run report.'
      }
      return report
    } finally {
      activeRequests.delete(input.runId)
    }
  })
  ipcMain.handle(IPC_CHANNELS.getRunReports, (event) => {
    assertTrustedSender(event)
    return workspaceStore.getRunReports()
  })
  ipcMain.handle(IPC_CHANNELS.clearRunReports, (event) => {
    assertTrustedSender(event)
    return workspaceStore.clearRunReports()
  })
  ipcMain.handle(IPC_CHANNELS.importOpenApi, async (event, input: { content: string }) => {
    assertTrustedSender(event)
    try {
      const doc = parseOpenApi(input.content)
      const collection = openApiToCollection(doc)
      return { collection, warnings: [] }
    } catch (err) {
      return { collection: { id: '', name: '', description: '', folders: [], requests: [] }, warnings: [(err as Error).message] }
    }
  })
  ipcMain.handle(IPC_CHANNELS.exportOpenApi, async (event, input: { collection: Collection }) => {
    assertTrustedSender(event)
    const openApi: any = {
      openapi: '3.1.0',
      info: { title: input.collection.name, version: '1.0.0' },
      paths: {}
    }

    for (const folder of input.collection.folders) {
      for (const req of folder.requests) {
        const pathId = req.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        if (!openApi.paths[pathId]) openApi.paths[pathId] = {}

        const method = req.method.toLowerCase()
        openApi.paths[pathId][method] = {
          summary: req.name || method.toUpperCase() + ' ' + req.url,
          description: req.description,
          parameters: req.query.map((q: import('../shared/domain').KeyValue) => ({
            name: q.key,
            in: 'query' as const,
            required: false,
            schema: { type: 'string' }
          })),
          responses: {
            '200': {
              description: 'Success'
            }
          }
        }

        if (req.body.type !== 'none' && req.body.type === 'raw' && req.body.format === 'json') {
          openApi.paths[pathId][method].requestBody = {
            content: { 'application/json': { schema: { type: 'object' } } }
          }
        }
      }
    }

    return JSON.stringify(openApi, null, 2)
  })
  ipcMain.handle(IPC_CHANNELS.getMcpInfo, (event): McpServerInfoSnapshot => {
    assertTrustedSender(event)
    const workspacePath = activeWorkspacePath()
    const cli = resolveCliScriptPath()
    const mcpServer = createPerseidMcpServer({ workspacePath, version: app.getVersion() })
    return {
      cliScriptPath: cli.path,
      cliScriptExists: cli.exists,
      workspacePath,
      nodeCommand: 'node',
      protocolVersion: DEFAULT_PROTOCOL_VERSION,
      tools: mcpServer.listTools().map((tool) => {
        const readOnly = tool.annotations?.readOnlyHint === true
        const openWorld = tool.annotations?.openWorldHint === true
        const destructive = tool.annotations?.destructiveHint === true
        return {
          name: tool.name,
          title: tool.annotations?.title ?? tool.name,
          description: tool.description,
          category: readOnly ? 'inspect' : openWorld ? 'execute' : 'manage',
          readOnly,
          destructive
        }
      }),
      resources: mcpServer.listResources().map((resource) => ({
        uri: resource.uri,
        name: resource.name,
        description: resource.description
      }))
    }
  })
  ipcMain.handle(IPC_CHANNELS.testMcpServer, async (event): Promise<McpServerTestResult> => {
    assertTrustedSender(event)
    const workspacePath = activeWorkspacePath()
    const cli = resolveCliScriptPath()
    if (!cli.exists) {
      return {
        ok: false,
        durationMs: 0,
        error: `MCP CLI bundle not found at ${cli.path}. Run "npm run build:cli" first.`
      }
    }
    return runMcpStdioHealthCheck(cli.path, workspacePath)
  })
  ipcMain.handle(IPC_CHANNELS.pickFile, async (event, rawInput?: unknown): Promise<PickedFileResult> => {
    assertTrustedSender(event)
    const input = (typeof rawInput === 'object' && rawInput !== null ? rawInput : {}) as PickFileInput
    const extensions = typeof input.accept === 'string'
      ? input.accept
          .split(',')
          .map((part) => part.trim().replace(/^\./, '').toLowerCase())
          .filter((ext) => /^[a-z0-9]+$/.test(ext))
      : []
    const filters = extensions.length > 0
      ? [
          { name: `Allowed files (${extensions.map((ext) => `.${ext}`).join(', ')})`, extensions },
          { name: 'All files', extensions: ['*'] }
        ]
      : undefined
    const dialogOptions: Electron.OpenDialogOptions = {
      title: typeof input.title === 'string' && input.title.trim() ? input.title.trim() : 'Select file',
      properties: ['openFile'],
      ...(filters ? { filters } : {})
    }
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true }
    }
    const filePath = result.filePaths[0]
    try {
      const info = await stat(filePath)
      const fileName = basename(filePath)
      const mimeType = detectMimeType(filePath)
      if (input.includePreview) {
        const format = input.base64Format === 'dataUrl' ? 'dataUrl' : 'base64'
        const encoded = await readFileEncoded(filePath, format)
        return {
          cancelled: false,
          filePath,
          fileName: encoded.fileName,
          mimeType: encoded.mimeType,
          sizeBytes: encoded.sizeBytes,
          base64Preview: formatBase64Preview(encoded.value),
          base64Length: encoded.value.length
        }
      }
      return {
        cancelled: false,
        filePath,
        fileName,
        mimeType,
        sizeBytes: info.size
      }
    } catch (error) {
      return {
        cancelled: false,
        filePath,
        error: error instanceof Error ? error.message : 'Unable to read selected file.'
      }
    }
  })
  ipcMain.handle(IPC_CHANNELS.encodeFile, async (event, rawInput: unknown): Promise<EncodeFileResult> => {
    assertTrustedSender(event)
    if (typeof rawInput !== 'object' || rawInput === null) {
      return { ok: false, error: 'Invalid encode file payload.' }
    }
    const input = rawInput as EncodeFileInput
    if (typeof input.filePath !== 'string' || !input.filePath.trim()) {
      return { ok: false, error: 'File path is required.' }
    }
    const format = input.format === 'dataUrl' ? 'dataUrl' : 'base64'
    try {
      const encoded = await readFileEncoded(input.filePath.trim(), format)
      return {
        ok: true,
        fileName: encoded.fileName,
        mimeType: encoded.mimeType,
        sizeBytes: encoded.sizeBytes,
        ...(input.previewOnly ? {} : { value: encoded.value }),
        preview: formatBase64Preview(encoded.value),
        length: encoded.value.length
      }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'Unable to encode file.'
      }
    }
  })
  ipcMain.handle(IPC_CHANNELS.getWorkspaceStorage, async (event): Promise<WorkspaceStorageInfo> => {
    assertTrustedSender(event)
    return buildStorageInfo()
  })
  ipcMain.handle(IPC_CHANNELS.pickWorkspaceFolder, async (event): Promise<PickWorkspaceFolderResult> => {
    assertTrustedSender(event)
    const dialogOptions: Electron.OpenDialogOptions = {
      title: 'Select Git-native Perseid workspace folder',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true }
    }
    const inspection = await inspectGitFolder(result.filePaths[0])
    return {
      cancelled: false,
      folderPath: inspection.folderPath,
      hasManifest: inspection.hasManifest,
      isEmpty: inspection.isEmpty,
      isGitRepo: inspection.isGitRepo,
      ...(inspection.branch ? { gitBranch: inspection.branch } : {})
    }
  })
  ipcMain.handle(IPC_CHANNELS.switchWorkspaceStorage, async (event, rawInput: unknown): Promise<WorkspaceReloadResult> => {
    assertTrustedSender(event)
    if (typeof rawInput !== 'object' || rawInput === null) {
      throw new Error('Invalid workspace storage switch payload.')
    }
    const input = rawInput as SwitchWorkspaceStorageInput
    if (input.mode === 'local') {
      workspaceStore = localStore
      appConfig = { mode: 'local', recentFolders: appConfig.recentFolders }
      await persistAppConfig()
      const [storage, workspace] = await Promise.all([buildStorageInfo(), workspaceStore.load()])
      return { storage, workspace }
    }
    if (input.mode !== 'folder' || typeof input.folderPath !== 'string' || !input.folderPath.trim()) {
      throw new Error('A folder path is required for Git-native workspace mode.')
    }
    const targetFolder = resolve(input.folderPath.trim())
    const inspection = await inspectGitFolder(targetFolder)
    const nextStore = new FolderWorkspaceStore(
      targetFolder,
      vaultDirectoryForFolder(userDataDir, targetFolder),
      secretCipher
    )

    if (!inspection.hasManifest) {
      if (input.exportCurrent) {
        const currentWorkspace = await workspaceStore.load()
        await writeFolderWorkspace(targetFolder, currentWorkspace)
        if (workspaceStore instanceof WorkspaceStore) {
          const encryptedSecrets = await workspaceStore.exportEncryptedSecrets()
          if (Object.keys(encryptedSecrets).length > 0) {
            await nextStore.seedEncryptedSecrets(encryptedSecrets)
          }
        }
      } else {
        await writeFolderWorkspace(targetFolder, createEmptyWorkspace())
      }
    }

    workspaceStore = nextStore
    const recentFolders = [
      targetFolder,
      ...appConfig.recentFolders.filter((entry) => resolve(entry).toLowerCase() !== targetFolder.toLowerCase())
    ].slice(0, 8)
    appConfig = { mode: 'folder', folderPath: targetFolder, recentFolders }
    await persistAppConfig()
    const [storage, workspace] = await Promise.all([buildStorageInfo(), workspaceStore.load()])
    return { storage, workspace }
  })
  ipcMain.handle(IPC_CHANNELS.reloadWorkspaceStorage, async (event): Promise<WorkspaceReloadResult> => {
    assertTrustedSender(event)
    const [storage, workspace] = await Promise.all([buildStorageInfo(), workspaceStore.load()])
    return { storage, workspace }
  })

  // Lockable Secret Vault IPC
  const vaultMetaPath = join(userDataDir, 'vault-meta.json')
  let vaultUnlocked = false
  interface VaultMeta { saltBase64?: string; hashBase64?: string }
  const readVaultMeta = async (): Promise<VaultMeta> => {
    try {
      return JSON.parse(await readFile(vaultMetaPath, 'utf8')) as VaultMeta
    } catch {
      return {}
    }
  }
  const verifyVaultPass = (meta: VaultMeta, pass: string): boolean => {
    if (!meta.saltBase64 || !meta.hashBase64) return true
    const salt = Buffer.from(meta.saltBase64, 'base64')
    const expected = Buffer.from(meta.hashBase64, 'base64')
    const actual = scryptSync(pass, salt, 32)
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }
  const getSecretCount = async (): Promise<number> => {
    const ws = await workspaceStore.load()
    return ws.environments.reduce((acc, env) => acc + env.variables.filter((v) => v.secret).length, 0)
  }
  const getVaultStatusSnapshot = async () => {
    const [meta, secretCount] = await Promise.all([readVaultMeta(), getSecretCount()])
    return { unlocked: vaultUnlocked, hasPassphrase: Boolean(meta.saltBase64 && meta.hashBase64), secretCount }
  }

  ipcMain.handle(IPC_CHANNELS.getVaultStatus, async (event) => {
    assertTrustedSender(event)
    return getVaultStatusSnapshot()
  })
  ipcMain.handle(IPC_CHANNELS.lockVault, async (event) => {
    assertTrustedSender(event)
    vaultUnlocked = false
    return getVaultStatusSnapshot()
  })
  ipcMain.handle(IPC_CHANNELS.unlockVault, async (event, input: { passphrase?: string } = {}) => {
    assertTrustedSender(event)
    const meta = await readVaultMeta()
    if (!verifyVaultPass(meta, input?.passphrase ?? '')) {
      return { ok: false, status: await getVaultStatusSnapshot(), error: 'Incorrect vault PIN or passphrase.' }
    }
    vaultUnlocked = true
    return { ok: true, status: await getVaultStatusSnapshot() }
  })
  ipcMain.handle(
    IPC_CHANNELS.setupVaultPassphrase,
    async (event, input: { currentPassphrase?: string; newPassphrase: string | null }) => {
      assertTrustedSender(event)
      const meta = await readVaultMeta()
      if (!verifyVaultPass(meta, input?.currentPassphrase ?? '')) {
        return { ok: false, status: await getVaultStatusSnapshot(), error: 'Current vault PIN or passphrase is incorrect.' }
      }
      const next = input?.newPassphrase
      if (!next || !next.trim()) {
        await rm(vaultMetaPath, { force: true })
        vaultUnlocked = true
        return { ok: true, status: await getVaultStatusSnapshot() }
      }
      if (next.length < 4) {
        return { ok: false, status: await getVaultStatusSnapshot(), error: 'Vault PIN or passphrase must be at least 4 characters.' }
      }
      const salt = randomBytes(16)
      const hash = scryptSync(next, salt, 32)
      await writeFile(vaultMetaPath, `${JSON.stringify({ saltBase64: salt.toString('base64'), hashBase64: hash.toString('base64') }, null, 2)}\n`, 'utf8')
      vaultUnlocked = true
      return { ok: true, status: await getVaultStatusSnapshot() }
    }
  )
  ipcMain.handle(IPC_CHANNELS.getVaultSecrets, async (event) => {
    assertTrustedSender(event)
    const ws = await workspaceStore.load()
    const encMap = workspaceStore instanceof WorkspaceStore
      ? await workspaceStore.exportEncryptedSecrets()
      : {}
    const items = ws.environments.flatMap((env) =>
      env.variables
        .filter((v) => v.secret)
        .map((v) => {
          const enc = encMap[v.id]
          let value: string | undefined
          if (vaultUnlocked && enc) {
            try { value = secretCipher.decrypt(enc) } catch { /* ignore */ }
          }
          return {
            environmentId: env.id,
            environmentName: env.name,
            variableId: v.id,
            key: v.key,
            enabled: v.enabled,
            hasValue: Boolean(v.hasValue || enc),
            ...(value !== undefined ? { value } : {})
          }
        })
    )
    return { unlocked: vaultUnlocked, items }
  })
  ipcMain.handle(IPC_CHANNELS.revealSecret, async (event, variableId: string) => {
    assertTrustedSender(event)
    if (!vaultUnlocked) return { ok: false, error: 'Unlock the Vault first to view secret values.' }
    const encMap = workspaceStore instanceof WorkspaceStore ? await workspaceStore.exportEncryptedSecrets() : {}
    const enc = encMap[variableId]
    if (!enc) return { ok: true, value: '' }
    try {
      return { ok: true, value: secretCipher.decrypt(enc) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Unable to decrypt secret.' }
    }
  })

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
  mainWindow = null
})
