import { contextBridge, ipcRenderer } from 'electron'
import {
  IPC_CHANNELS,
  type AppInfo,
  type EncodeFileInput,
  type EncodeFileResult,
  type ExecuteRequestInput,
  type ExecuteRequestResult,
  type ExecuteSequenceInput,
  type McpServerInfoSnapshot,
  type McpServerTestResult,
  type PerseidBridge,
  type PickFileInput,
  type PickedFileResult,
  type PickWorkspaceFolderResult,
  type ImportOpenApiResult,
  type ExportOpenApiResult,
  type RealtimeConnectInput,
  type RealtimeSendInput,
  type RealtimeStreamEvent,
  type SaveWorkspaceInput,
  type SequencePromptRequest,
  type SequencePromptResponse,
  type SequenceStepProgressEvent,
  type SwitchWorkspaceStorageInput,
  type VaultRevealResult,
  type VaultSecretsResult,
  type VaultStatus,
  type VaultUnlockResult,
  type WorkspaceReloadResult,
  type WorkspaceStorageInfo
} from '../shared/ipc'
import type { WorkspaceData } from '../shared/storage'
import type { CookieEntry, HistoryEntry } from '../shared/domain'
import type { RunReport } from '../shared/testing'

const bridge: PerseidBridge = {
  getAppInfo: () => ipcRenderer.invoke(IPC_CHANNELS.getAppInfo) as Promise<AppInfo>,
  getWorkspace: () => ipcRenderer.invoke(IPC_CHANNELS.getWorkspace) as Promise<WorkspaceData>,
  saveWorkspace: (input: SaveWorkspaceInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.saveWorkspace, input) as Promise<WorkspaceData>,
  executeRequest: (input: ExecuteRequestInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.executeRequest, input) as Promise<ExecuteRequestResult>,
  cancelRequest: (runId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.cancelRequest, runId) as Promise<boolean>,
  getHistory: () => ipcRenderer.invoke(IPC_CHANNELS.getHistory) as Promise<HistoryEntry[]>,
  clearHistory: () => ipcRenderer.invoke(IPC_CHANNELS.clearHistory) as Promise<void>,
  getCookies: () => ipcRenderer.invoke(IPC_CHANNELS.getCookies) as Promise<CookieEntry[]>,
  clearCookies: () => ipcRenderer.invoke(IPC_CHANNELS.clearCookies) as Promise<void>,
  executeSequence: (input: ExecuteSequenceInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.executeSequence, input) as Promise<RunReport>,
  onSequencePrompt: (listener: (prompt: SequencePromptRequest) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: SequencePromptRequest) => {
      listener(payload)
    }
    ipcRenderer.on(IPC_CHANNELS.sequencePrompt, wrapped)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.sequencePrompt, wrapped)
    }
  },
  submitSequencePrompt: (input: SequencePromptResponse) =>
    ipcRenderer.invoke(IPC_CHANNELS.submitSequencePrompt, input) as Promise<boolean>,
  onSequenceProgress: (listener: (progress: SequenceStepProgressEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: SequenceStepProgressEvent) => {
      listener(payload)
    }
    ipcRenderer.on(IPC_CHANNELS.sequenceProgress, wrapped)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.sequenceProgress, wrapped)
    }
  },
  realtimeConnect: (input: RealtimeConnectInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.realtimeConnect, input) as Promise<boolean>,
  realtimeSend: (input: RealtimeSendInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.realtimeSend, input) as Promise<boolean>,
  realtimeDisconnect: (sessionId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.realtimeDisconnect, sessionId) as Promise<boolean>,
  onRealtimeEvent: (listener: (event: RealtimeStreamEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: RealtimeStreamEvent) => {
      listener(payload)
    }
    ipcRenderer.on(IPC_CHANNELS.realtimeEvent, wrapped)
    return () => {
      ipcRenderer.removeListener(IPC_CHANNELS.realtimeEvent, wrapped)
    }
  },
  importOpenApi: (input: { content: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.importOpenApi, input) as Promise<ImportOpenApiResult>,
  exportOpenApi: (input: { collection: import('../shared/domain').Collection }) =>
    ipcRenderer.invoke(IPC_CHANNELS.exportOpenApi, input) as Promise<ExportOpenApiResult>,
  getRunReports: () => ipcRenderer.invoke(IPC_CHANNELS.getRunReports) as Promise<RunReport[]>,
  clearRunReports: () => ipcRenderer.invoke(IPC_CHANNELS.clearRunReports) as Promise<void>,
  getMcpInfo: () => ipcRenderer.invoke(IPC_CHANNELS.getMcpInfo) as Promise<McpServerInfoSnapshot>,
  testMcpServer: () => ipcRenderer.invoke(IPC_CHANNELS.testMcpServer) as Promise<McpServerTestResult>,
  pickFile: (input?: PickFileInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.pickFile, input) as Promise<PickedFileResult>,
  encodeFile: (input: EncodeFileInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.encodeFile, input) as Promise<EncodeFileResult>,
  getWorkspaceStorage: () =>
    ipcRenderer.invoke(IPC_CHANNELS.getWorkspaceStorage) as Promise<WorkspaceStorageInfo>,
  pickWorkspaceFolder: () =>
    ipcRenderer.invoke(IPC_CHANNELS.pickWorkspaceFolder) as Promise<PickWorkspaceFolderResult>,
  switchWorkspaceStorage: (input: SwitchWorkspaceStorageInput) =>
    ipcRenderer.invoke(IPC_CHANNELS.switchWorkspaceStorage, input) as Promise<WorkspaceReloadResult>,
  reloadWorkspaceStorage: () =>
    ipcRenderer.invoke(IPC_CHANNELS.reloadWorkspaceStorage) as Promise<WorkspaceReloadResult>,
  getVaultStatus: () =>
    ipcRenderer.invoke(IPC_CHANNELS.getVaultStatus) as Promise<VaultStatus>,
  setupVaultPassphrase: (input: { currentPassphrase?: string; newPassphrase: string | null }) =>
    ipcRenderer.invoke(IPC_CHANNELS.setupVaultPassphrase, input) as Promise<VaultUnlockResult>,
  unlockVault: (input: { passphrase?: string }) =>
    ipcRenderer.invoke(IPC_CHANNELS.unlockVault, input) as Promise<VaultUnlockResult>,
  lockVault: () =>
    ipcRenderer.invoke(IPC_CHANNELS.lockVault) as Promise<VaultStatus>,
  getVaultSecrets: () =>
    ipcRenderer.invoke(IPC_CHANNELS.getVaultSecrets) as Promise<VaultSecretsResult>,
  revealSecret: (variableId: string) =>
    ipcRenderer.invoke(IPC_CHANNELS.revealSecret, variableId) as Promise<VaultRevealResult>
}

contextBridge.exposeInMainWorld('perseid', bridge)
