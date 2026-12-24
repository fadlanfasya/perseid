import type { Collection, CollectionFolder, CookieEntry, HistoryEntry, KeyValue, RequestDefinition } from '../../shared/domain'
import type {
  AppInfo,
  EncodeFileInput,
  EncodeFileResult,
  ExecuteRequestInput,
  ExecuteRequestResult,
  ExecuteSequenceInput,
  GitActionResult,
  GitCommitInput,
  GitSyncStatus,
  GitSyncStatusInput,
  GrpcInvokeInput,
  GrpcInvokeResult,
  GrpcLoadProtoInput,
  GrpcReflectInput,
  GrpcSchemaResult,
  ImportOpenApiResult,
  McpServerInfoSnapshot,
  McpServerTestResult,
  MockRequestLog,
  MockServerStatus,
  OpenApiExportInput,
  OpenTerminalResult,
  PerseidBridge,
  PickFileInput,
  PickedDataFileResult,
  PickedFileResult,
  PickedTextFileResult,
  PickTextFileInput,
  PickWorkspaceFolderResult,
  RealtimeConnectInput,
  RealtimeSendInput,
  RealtimeStreamEvent,
  SaveWorkspaceInput,
  SequenceLoadProgressEvent,
  SequenceLoadTestInput,
  SequenceLoadTestResult,
  SequencePromptRequest,
  SequencePromptResponse,
  SequenceStepProgressEvent,
  StartMockServerInput,
  SwitchWorkspaceStorageInput,
  UpdateCheckResult,
  VaultRevealResult,
  VaultSecretsResult,
  VaultStatus,
  VaultUnlockResult,
  WorkspaceReloadResult,
  WorkspaceStorageInfo
} from '../../shared/ipc'
import { openApiToCollection, parseOpenApi } from '../../shared/openapi'
import type { WorkspaceData } from '../../shared/storage'
import type { RunReport } from '../../shared/testing'

type WailsAppBindings = Record<string, (...args: unknown[]) => Promise<unknown>>
type WailsRuntime = {
  EventsOn?: (eventName: string, callback: (...data: unknown[]) => void) => () => void
}

declare global {
  interface Window {
    go?: { main?: { App?: WailsAppBindings } }
    runtime?: WailsRuntime
  }
}

async function waitForGoApp(): Promise<WailsAppBindings> {
  for (let i = 0; i < 150; i += 1) {
    const app = window.go?.main?.App
    if (app) return app
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('Wails desktop bindings are unavailable.')
}

async function callJson<T>(method: string, ...args: unknown[]): Promise<T> {
  const app = await waitForGoApp()
  const fn = app[method]
  if (typeof fn !== 'function') {
    throw new Error(`Wails Go binding "${method}" is missing.`)
  }
  const raw = await fn(...args)
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as T
}

function subscribeWailsEvent<T>(eventName: string, listener: (payload: T) => void): () => void {
  let active = true
  let unsubscribe: (() => void) | undefined

  const attach = () => {
    if (!active) return
    const eventsOn = window.runtime?.EventsOn
    if (typeof eventsOn === 'function') {
      unsubscribe = eventsOn(eventName, (raw: unknown) => {
        if (!active) return
        try {
          const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as T
          listener(parsed)
        } catch {
          // Ignore malformed event payloads
        }
      })
      return
    }
    window.setTimeout(attach, 30)
  }

  attach()
  return () => {
    active = false
    if (unsubscribe) unsubscribe()
  }
}

function collectRequestsRecursive(container: Collection | CollectionFolder): RequestDefinition[] {
  const list = [...container.requests]
  for (const folder of container.folders) {
    list.push(...collectRequestsRecursive(folder))
  }
  return list
}

function exportCollectionToOpenApi(collection: Collection): string {
  const paths: Record<string, Record<string, unknown>> = {}
  for (const req of collectRequestsRecursive(collection)) {
    let pathKey = req.url || '/'
    try {
      const parsed = new URL(req.url.replace(/\{\{[^}]+\}\}/g, 'placeholder'))
      pathKey = parsed.pathname || '/'
    } catch {
      pathKey = req.url.startsWith('/') ? req.url : `/${req.url}`
    }
    if (!paths[pathKey]) paths[pathKey] = {}
    const method = req.method.toLowerCase()
    paths[pathKey][method] = {
      summary: req.name || `${req.method} ${pathKey}`,
      ...(req.description ? { description: req.description } : {}),
      parameters: req.query
        .filter((q: KeyValue) => q.key.trim())
        .map((q: KeyValue) => ({
          name: q.key,
          in: 'query',
          required: false,
          schema: { type: 'string', default: q.value }
        })),
      responses: { '200': { description: 'OK' } }
    }
  }
  return JSON.stringify(
    {
      openapi: '3.1.0',
      info: {
        title: collection.name || 'Perseid Collection',
        version: '1.0.0',
        ...(collection.description ? { description: collection.description } : {})
      },
      paths
    },
    null,
    2
  )
}

export function installWailsBridge(): void {
  if (typeof window === 'undefined' || window.perseid) return

  const bridge: PerseidBridge = {
    getAppInfo: () => callJson<AppInfo>('GetAppInfo'),
    checkForUpdates: () => callJson<UpdateCheckResult>('CheckForUpdates'),
    openExternalUrl: async (targetUrl: string) => {
      const app = await waitForGoApp()
      return Boolean(await app.OpenExternalURL(targetUrl))
    },
    getWorkspace: () => callJson<WorkspaceData>('GetWorkspace'),
    saveWorkspace: (input: SaveWorkspaceInput) =>
      callJson<WorkspaceData>('SaveWorkspace', JSON.stringify(input)),
    executeRequest: (input: ExecuteRequestInput) =>
      callJson<ExecuteRequestResult>('ExecuteRequest', JSON.stringify(input)),
    cancelRequest: async (runId: string) => {
      const app = await waitForGoApp()
      return Boolean(await app.CancelRequest(runId))
    },
    fetchOAuth2Token: (input) =>
      callJson('FetchOAuth2Token', JSON.stringify(input)),
    clearOAuth2Tokens: async () => {
      const app = await waitForGoApp()
      await app.ClearOAuth2Tokens()
    },
    getHistory: () => callJson<HistoryEntry[]>('GetHistory'),
    clearHistory: async () => {
      const app = await waitForGoApp()
      await app.ClearHistory()
    },
    getCookies: () => callJson<CookieEntry[]>('GetCookies'),
    clearCookies: async () => {
      const app = await waitForGoApp()
      await app.ClearCookies()
    },
    executeSequence: (input: ExecuteSequenceInput) =>
      callJson<RunReport>('ExecuteSequence', JSON.stringify(input)),
    runSequenceLoadTest: (input: SequenceLoadTestInput) =>
      callJson<SequenceLoadTestResult>('RunSequenceLoadTest', JSON.stringify(input)),
    onSequenceLoadProgress: (listener: (progress: SequenceLoadProgressEvent) => void) =>
      subscribeWailsEvent<SequenceLoadProgressEvent>('sequence:load-progress', listener),
    startMockServer: (input: StartMockServerInput) =>
      callJson<MockServerStatus>('StartMockServer', JSON.stringify(input)),
    stopMockServer: () => callJson<MockServerStatus>('StopMockServer'),
    getMockServerStatus: () => callJson<MockServerStatus>('GetMockServerStatus'),
    onMockServerLog: (listener: (log: MockRequestLog) => void) =>
      subscribeWailsEvent<MockRequestLog>('mock:log', listener),
    grpcLoadProto: (input: GrpcLoadProtoInput) =>
      callJson<GrpcSchemaResult>('GrpcLoadProto', JSON.stringify(input)),
    grpcReflect: (input: GrpcReflectInput) =>
      callJson<GrpcSchemaResult>('GrpcReflect', JSON.stringify(input)),
    grpcInvoke: (input: GrpcInvokeInput) =>
      callJson<GrpcInvokeResult>('GrpcInvoke', JSON.stringify(input)),
    onSequencePrompt: (listener: (prompt: SequencePromptRequest) => void) =>
      subscribeWailsEvent<SequencePromptRequest>('sequence:prompt', listener),
    submitSequencePrompt: async (input: SequencePromptResponse) => {
      const app = await waitForGoApp()
      return Boolean(await app.SubmitSequencePrompt(JSON.stringify(input)))
    },
    onSequenceProgress: (listener: (progress: SequenceStepProgressEvent) => void) =>
      subscribeWailsEvent<SequenceStepProgressEvent>('sequence:progress', listener),
    realtimeConnect: async (input: RealtimeConnectInput) => {
      const app = await waitForGoApp()
      return Boolean(await app.RealtimeConnect(JSON.stringify(input)))
    },
    realtimeSend: async (input: RealtimeSendInput) => {
      const app = await waitForGoApp()
      return Boolean(await app.RealtimeSend(JSON.stringify(input)))
    },
    realtimeDisconnect: async (sessionId: string) => {
      const app = await waitForGoApp()
      return Boolean(await app.RealtimeDisconnect(sessionId))
    },
    onRealtimeEvent: (listener: (event: RealtimeStreamEvent) => void) =>
      subscribeWailsEvent<RealtimeStreamEvent>('realtime:event', listener),
    getRunReports: () => callJson<RunReport[]>('GetRunReports'),
    clearRunReports: async () => {
      const app = await waitForGoApp()
      await app.ClearRunReports()
    },
    importOpenApi: async (input: { content: string }): Promise<ImportOpenApiResult> => {
      try {
        const doc = parseOpenApi(input.content)
        const collection = openApiToCollection(doc)
        return { collection, warnings: [] }
      } catch (err) {
        return {
          collection: { id: '', name: '', description: '', folders: [], requests: [] },
          warnings: [err instanceof Error ? err.message : 'Failed to parse OpenAPI document.']
        }
      }
    },
    exportOpenApi: async (input: OpenApiExportInput): Promise<string> =>
      exportCollectionToOpenApi(input.collection),
    getMcpInfo: () => callJson<McpServerInfoSnapshot>('GetMcpInfo'),
    testMcpServer: () => callJson<McpServerTestResult>('TestMcpServer'),
    pickFile: (input?: PickFileInput) =>
      callJson<PickedFileResult>('PickFile', JSON.stringify(input ?? {})),
    pickDataFile: () => callJson<PickedDataFileResult>('PickDataFile'),
    pickTextFile: (input?: PickTextFileInput) =>
      callJson<PickedTextFileResult>('PickTextFile', JSON.stringify(input ?? {})),
    encodeFile: (input: EncodeFileInput) =>
      callJson<EncodeFileResult>('EncodeFile', JSON.stringify(input)),
    getWorkspaceStorage: () => callJson<WorkspaceStorageInfo>('GetWorkspaceStorage'),
    pickWorkspaceFolder: () => callJson<PickWorkspaceFolderResult>('PickWorkspaceFolder'),
    switchWorkspaceStorage: (input: SwitchWorkspaceStorageInput) =>
      callJson<WorkspaceReloadResult>('SwitchWorkspaceStorage', JSON.stringify(input)),
    reloadWorkspaceStorage: () => callJson<WorkspaceReloadResult>('ReloadWorkspaceStorage'),
    getGitSyncStatus: (input?: GitSyncStatusInput) =>
      callJson<GitSyncStatus>('GetGitSyncStatus', JSON.stringify(input ?? {})),
    gitPull: () => callJson<GitActionResult>('GitPull'),
    gitCommit: (input: GitCommitInput) =>
      callJson<GitActionResult>('GitCommit', JSON.stringify(input)),
    gitPush: () => callJson<GitActionResult>('GitPush'),
    openGitTerminal: () => callJson<OpenTerminalResult>('OpenGitTerminal'),
    getVaultStatus: () => callJson<VaultStatus>('GetVaultStatus'),
    setupVaultPassphrase: (input: { currentPassphrase?: string; newPassphrase: string | null }) =>
      callJson<VaultUnlockResult>('SetupVaultPassphrase', JSON.stringify(input)),
    unlockVault: (input: { passphrase?: string }) =>
      callJson<VaultUnlockResult>('UnlockVault', JSON.stringify(input)),
    lockVault: () => callJson<VaultStatus>('LockVault'),
    getVaultSecrets: () => callJson<VaultSecretsResult>('GetVaultSecrets'),
    revealSecret: (variableId: string) => callJson<VaultRevealResult>('RevealSecret', variableId)
  }

  window.perseid = bridge
}

installWailsBridge()
