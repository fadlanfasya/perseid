import type { AuthConfig, Collection, CookieEntry, Environment, FileEncodingMode, HistoryEntry, HttpMethod, RequestDefinition, ResponseSummary, WorkspaceSettings } from './domain'
import type { WorkspaceData } from './storage'
import type { RunReport, SequenceDefinition, StepInputPrompt } from './testing'

export interface McpToolSummary {
  name: string
  title: string
  description: string
  category: 'inspect' | 'execute' | 'manage'
  readOnly: boolean
  destructive: boolean
}

export interface McpResourceSummary {
  uri: string
  name: string
  description: string
}

export interface McpServerInfoSnapshot {
  cliScriptPath: string
  cliScriptExists: boolean
  workspacePath: string
  nodeCommand: string
  protocolVersion: string
  tools: McpToolSummary[]
  resources: McpResourceSummary[]
}

export interface McpServerTestResult {
  ok: boolean
  durationMs: number
  protocolVersion?: string
  serverName?: string
  serverVersion?: string
  toolCount?: number
  resourceCount?: number
  error?: string
}

export interface UpdateCheckResult {
  ok: boolean
  currentVersion: string
  latestVersion?: string
  updateAvailable: boolean
  releaseName?: string
  releaseUrl?: string
  downloadUrl?: string
  publishedAt?: string
  notes?: string
  checkedAt?: string
  error?: string
}

export interface AppInfo {
  name: string
  version: string
  platform: string
}

export interface SaveWorkspaceInput {
  collections: Collection[]
  environments: Environment[]
  sequences: SequenceDefinition[]
  settings: WorkspaceSettings
  secretChanges: Record<string, string | null>
}

export interface FetchOAuth2TokenInput {
  auth: Extract<AuthConfig, { type: 'oauth2' }>
}

export interface FetchOAuth2TokenResult {
  ok: boolean
  tokenType?: string
  scope?: string
  expiresIn?: number
  expiresAt?: string
  hasRefreshToken?: boolean
  accessTokenPreview?: string
  error?: string
}

export interface ExecuteRequestInput {
  runId: string
  request: RequestDefinition
}

export interface ScriptVariableChange {
  action: 'set' | 'unset'
  key: string
  secret: boolean
  valuePreview?: string
}

export interface ScriptLogEntry {
  level: 'log' | 'warn' | 'error'
  message: string
}

export interface ScriptPhaseResult {
  phase: 'preRequest' | 'postResponse'
  durationMs: number
  changes: ScriptVariableChange[]
  logs: ScriptLogEntry[]
  error?: string
}

export interface ScriptExecutionSummary {
  preRequest?: ScriptPhaseResult
  postResponse?: ScriptPhaseResult
}

export interface ExecuteRequestResult {
  runId: string
  startedAt: string
  response: ResponseSummary
  cancelled: boolean
  historyError?: string
  scriptResult?: ScriptExecutionSummary
  workspaceUpdated?: boolean
  updatedEnvironmentName?: string
}

export interface ExecuteSequenceInput {
  runId: string
  sequenceId: string
  dataRows?: Array<Record<string, string>>
  dataFilePath?: string
  startStepIndex?: number
  endStepIndex?: number
  seedVariables?: Record<string, string>
}

export interface SequencePromptRequest {
  runId: string
  stepId: string
  stepIndex: number
  totalSteps: number
  requestName: string
  method: HttpMethod
  url: string
  prompts: StepInputPrompt[]
}

export interface SequencePromptResponse {
  runId: string
  stepId: string
  cancelled: boolean
  values: Record<string, string>
  fileModes?: Record<string, FileEncodingMode>
}

export interface PickFileInput {
  title?: string
  accept?: string
  includePreview?: boolean
  base64Format?: 'base64' | 'dataUrl'
}

export interface PickedFileResult {
  cancelled: boolean
  filePath?: string
  fileName?: string
  mimeType?: string
  sizeBytes?: number
  base64Preview?: string
  base64Length?: number
  error?: string
}

export interface PickedDataFileResult {
  cancelled: boolean
  filePath?: string
  fileName?: string
  sizeBytes?: number
  format?: 'csv' | 'json'
  columns?: string[]
  rowCount?: number
  inlineText?: string
  preview?: string
  error?: string
}

export interface PickTextFileInput {
  title?: string
  filterLabel?: string
  filterGlob?: string
  maxBytes?: number
}

export interface PickedTextFileResult {
  cancelled: boolean
  filePath?: string
  fileName?: string
  sizeBytes?: number
  content?: string
  error?: string
}

export interface EncodeFileInput {
  filePath: string
  format: 'base64' | 'dataUrl'
  previewOnly?: boolean
}

export interface EncodeFileResult {
  ok: boolean
  fileName?: string
  mimeType?: string
  sizeBytes?: number
  value?: string
  preview?: string
  length?: number
  error?: string
}

export interface WorkspaceStorageInfo {
  mode: 'local' | 'folder'
  path: string
  folderPath?: string
  recentFolders: string[]
  isGitRepo?: boolean
  gitBranch?: string
  gitChangedFiles?: number
}

export interface PickWorkspaceFolderResult {
  cancelled: boolean
  folderPath?: string
  hasManifest?: boolean
  isEmpty?: boolean
  isGitRepo?: boolean
  gitBranch?: string
}

export interface SwitchWorkspaceStorageInput {
  mode: 'local' | 'folder'
  folderPath?: string
  exportCurrent?: boolean
}

export interface WorkspaceReloadResult {
  storage: WorkspaceStorageInfo
  workspace: WorkspaceData
}

export interface GitFileChange {
  path: string
  status: string
  label: string
  staged: boolean
}

export interface GitSyncStatus {
  isFolderMode: boolean
  isGitRepo: boolean
  gitAvailable: boolean
  folderPath?: string
  repoRoot?: string
  branch?: string
  upstream?: string
  hasRemote: boolean
  ahead: number
  behind: number
  hasConflicts: boolean
  changes: GitFileChange[]
  otherRepoChangesCount: number
  lastCommitHash?: string
  lastCommitSubject?: string
  error?: string
}

export interface GitSyncStatusInput {
  fetch?: boolean
}

export interface GitCommitInput {
  message: string
  push?: boolean
  paths?: string[]
}

export interface GitActionResult {
  ok: boolean
  summary?: string
  output?: string
  error?: string
  commitHash?: string
  reloaded?: WorkspaceReloadResult
  status: GitSyncStatus
}

export interface OpenTerminalResult {
  ok: boolean
  error?: string
}

export interface VaultStatus {
  unlocked: boolean
  hasPassphrase: boolean
  secretCount: number
}

export interface VaultSecretItem {
  environmentId: string
  environmentName: string
  variableId: string
  key: string
  enabled: boolean
  hasValue: boolean
  value?: string
}

export interface VaultUnlockResult {
  ok: boolean
  status: VaultStatus
  error?: string
}

export interface VaultSecretsResult {
  unlocked: boolean
  items: VaultSecretItem[]
}

export interface VaultRevealResult {
  ok: boolean
  value?: string
  error?: string
}

export interface SequenceStepProgressEvent {
  runId: string
  sequenceId: string
  stepId: string
  stepIndex: number
  totalSteps: number
  phase: 'waiting' | 'prompting' | 'running' | 'retrying' | 'polling' | 'passed' | 'failed' | 'skipped' | 'cancelled'
  attempt?: number
  maxAttempts?: number
  delayMs?: number
  iterationIndex?: number
  totalIterations?: number
  durationMs?: number
  httpStatus?: number
  error?: string
}

export interface OpenApiImportInput {
  content: string
  name?: string
}

export interface OpenApiExportInput {
  collection: Collection
}

export interface OpenApiImportResult {
  collection: Collection
  warnings: string[]
}

export type ImportOpenApiResult = OpenApiImportResult

export interface OpenApiExportResult {
  openApi: string
}

export type ExportOpenApiResult = string

export interface SequenceLoadTestInput {
  runId: string
  sequenceId: string
  concurrency: number
  iterations: number
  thinkTimeMs?: number
}

export interface SequenceLoadProgressEvent {
  runId: string
  sequenceId: string
  completedIterations: number
  totalIterations: number
  passedIterations: number
  failedIterations: number
  totalRequests: number
  failedRequests: number
  elapsedMs: number
  currentRps: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
}

export interface LoadTestHistogramBucket {
  label: string
  count: number
}

export interface LoadTestStepMetric {
  stepId: string
  requestName: string
  method?: string
  count: number
  passed: number
  failed: number
  errorRate: number
  minMs: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
}

export interface SequenceLoadTestResult {
  runId: string
  sequenceId: string
  sequenceName: string
  concurrency: number
  iterations: number
  completedIterations: number
  passedIterations: number
  failedIterations: number
  cancelled: boolean
  durationMs: number
  totalRequests: number
  failedRequests: number
  errorRate: number
  rps: number
  minMs: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  histogram: LoadTestHistogramBucket[]
  steps: LoadTestStepMetric[]
  sampleErrors: string[]
}

export interface StartMockServerInput {
  collectionId: string
  port: number
  latencyMs?: number
  enableCors: boolean
}

export interface MockRouteSummary {
  method: string
  path: string
  requestId: string
  requestName: string
  exampleCount: number
  statuses: number[]
}

export interface MockRequestLog {
  id: string
  timestamp: string
  method: string
  path: string
  query?: string
  status: number
  matched: boolean
  matchedRoute?: string
  matchedRequestName?: string
  exampleName?: string
  durationMs: number
}

export interface MockServerStatus {
  running: boolean
  collectionId?: string
  collectionName?: string
  port?: number
  baseUrl?: string
  latencyMs?: number
  enableCors: boolean
  routes: MockRouteSummary[]
  recentLogs: MockRequestLog[]
  error?: string
}

export interface GrpcMethodSummary {
  service: string
  method: string
  fullName: string
  inputType: string
  outputType: string
  clientStreaming: boolean
  serverStreaming: boolean
  sampleRequest: string
}

export interface GrpcServiceSummary {
  name: string
  methods: GrpcMethodSummary[]
}

export interface GrpcSchemaResult {
  ok: boolean
  source?: 'reflection' | 'proto'
  services: GrpcServiceSummary[]
  error?: string
}

export interface GrpcReflectInput {
  address: string
  useTls: boolean
  allowInsecureTls?: boolean
  metadata?: Record<string, string>
}

export interface GrpcLoadProtoInput {
  content: string
  fileName?: string
}

export interface GrpcInvokeInput {
  address: string
  useTls: boolean
  allowInsecureTls?: boolean
  service: string
  method: string
  payloadJson: string
  metadata?: Record<string, string>
  timeoutMs?: number
}

export interface GrpcInvokeResult {
  ok: boolean
  grpcStatus: number
  grpcStatusText: string
  grpcMessage?: string
  durationMs: number
  sizeBytes: number
  responseJson: string
  responseHeaders: Record<string, string>
  responseTrailers: Record<string, string>
  error?: string
}

export interface RealtimeConnectInput {
  sessionId: string
  protocol: 'ws' | 'sse'
  url: string
  headers?: Record<string, string>
}

export interface RealtimeSendInput {
  sessionId: string
  payload: string
}

export interface RealtimeStreamEvent {
  sessionId: string
  kind: 'status' | 'message' | 'error'
  status?: 'connecting' | 'open' | 'closed'
  direction?: 'in' | 'out'
  eventType?: string
  data: string
  timestamp: string
}

export interface PerseidBridge {
  getAppInfo(): Promise<AppInfo>
  checkForUpdates?(): Promise<UpdateCheckResult>
  openExternalUrl?(url: string): Promise<boolean>
  getWorkspace(): Promise<WorkspaceData>
  saveWorkspace(input: SaveWorkspaceInput): Promise<WorkspaceData>
  executeRequest(input: ExecuteRequestInput): Promise<ExecuteRequestResult>
  cancelRequest(runId: string): Promise<boolean>
  fetchOAuth2Token?(input: FetchOAuth2TokenInput): Promise<FetchOAuth2TokenResult>
  clearOAuth2Tokens?(): Promise<void>
  getHistory(): Promise<HistoryEntry[]>
  clearHistory(): Promise<void>
  getCookies(): Promise<CookieEntry[]>
  clearCookies(): Promise<void>
  executeSequence(input: ExecuteSequenceInput): Promise<RunReport>
  runSequenceLoadTest?(input: SequenceLoadTestInput): Promise<SequenceLoadTestResult>
  onSequenceLoadProgress?(listener: (progress: SequenceLoadProgressEvent) => void): () => void
  startMockServer?(input: StartMockServerInput): Promise<MockServerStatus>
  stopMockServer?(): Promise<MockServerStatus>
  getMockServerStatus?(): Promise<MockServerStatus>
  onMockServerLog?(listener: (log: MockRequestLog) => void): () => void
  grpcLoadProto?(input: GrpcLoadProtoInput): Promise<GrpcSchemaResult>
  grpcReflect?(input: GrpcReflectInput): Promise<GrpcSchemaResult>
  grpcInvoke?(input: GrpcInvokeInput): Promise<GrpcInvokeResult>
  onSequencePrompt(listener: (prompt: SequencePromptRequest) => void): () => void
  submitSequencePrompt(input: SequencePromptResponse): Promise<boolean>
  onSequenceProgress(listener: (progress: SequenceStepProgressEvent) => void): () => void
  realtimeConnect(input: RealtimeConnectInput): Promise<boolean>
  realtimeSend(input: RealtimeSendInput): Promise<boolean>
  realtimeDisconnect(sessionId: string): Promise<boolean>
  onRealtimeEvent(listener: (event: RealtimeStreamEvent) => void): () => void
  getRunReports(): Promise<RunReport[]>
  clearRunReports(): Promise<void>
  importOpenApi(input: OpenApiImportInput): Promise<OpenApiImportResult>
  exportOpenApi(input: OpenApiExportInput): Promise<string>
  getMcpInfo(): Promise<McpServerInfoSnapshot>
  testMcpServer(): Promise<McpServerTestResult>
  pickFile(input?: PickFileInput): Promise<PickedFileResult>
  pickDataFile?(): Promise<PickedDataFileResult>
  pickTextFile?(input?: PickTextFileInput): Promise<PickedTextFileResult>
  encodeFile(input: EncodeFileInput): Promise<EncodeFileResult>
  getWorkspaceStorage(): Promise<WorkspaceStorageInfo>
  pickWorkspaceFolder(): Promise<PickWorkspaceFolderResult>
  switchWorkspaceStorage(input: SwitchWorkspaceStorageInput): Promise<WorkspaceReloadResult>
  reloadWorkspaceStorage(): Promise<WorkspaceReloadResult>
  getGitSyncStatus(input?: GitSyncStatusInput): Promise<GitSyncStatus>
  gitPull(): Promise<GitActionResult>
  gitCommit(input: GitCommitInput): Promise<GitActionResult>
  gitPush(): Promise<GitActionResult>
  openGitTerminal(): Promise<OpenTerminalResult>
  getVaultStatus(): Promise<VaultStatus>
  setupVaultPassphrase(input: { currentPassphrase?: string; newPassphrase: string | null }): Promise<VaultUnlockResult>
  unlockVault(input: { passphrase?: string }): Promise<VaultUnlockResult>
  lockVault(): Promise<VaultStatus>
  getVaultSecrets(): Promise<VaultSecretsResult>
  revealSecret(variableId: string): Promise<VaultRevealResult>
}
