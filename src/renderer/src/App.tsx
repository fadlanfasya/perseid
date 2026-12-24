import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Collection, Environment, FileEncodingMode, HistoryEntry, RequestDefinition, WorkspaceSettings } from '../../shared/domain'
import type {
  AppInfo,
  ExecuteRequestResult,
  GitSyncStatus,
  SequencePromptRequest,
  SwitchWorkspaceStorageInput,
  UpdateCheckResult,
  VaultStatus,
  WorkspaceReloadResult,
  WorkspaceStorageInfo
} from '../../shared/ipc'
import type { WorkspaceData } from '../../shared/storage'
import type { RunReport } from '../../shared/testing'
import { CollectionsView } from './CollectionsView'
import { CommandPalette } from './CommandPalette'
import { DocsView } from './DocsView'
import { EnvironmentsView } from './EnvironmentsView'
import { GitSyncPopover } from './GitSyncPopover'
import { GrpcView } from './GrpcView'
import { HistoryView } from './HistoryView'
import { MockServerView } from './MockServerView'
import { RealtimeView } from './RealtimeView'
import { ReportsView } from './ReportsView'
import { SequencesView } from './SequencesView'
import { SequencePromptModal } from './SequencePromptModal'
import { SettingsView, type SettingsTab } from './SettingsView'
import { VaultView } from './VaultView'
import perseidHorizontalColor from './assets/perseid-horizontal-color.svg'
import perseidHorizontalDark from './assets/perseid-horizontal-dark.svg'
import { cloneRequest, createCollection, createId } from './workspace-utils'

type Section = 'collections' | 'environments' | 'vault' | 'history' | 'sequences' | 'reports' | 'docs' | 'streams' | 'mock' | 'grpc' | 'settings'

const navigation: { id: Section; label: string; detail: string; icon: ReactNode }[] = [
  {
    id: 'collections',
    label: 'Collections',
    detail: 'Requests and folders',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <path d="M2 4h5l2 2h7v8H2V4z" />
      </svg>
    )
  },
  {
    id: 'environments',
    label: 'Environments',
    detail: 'Variables and secrets',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <rect x="2.5" y="2.5" width="13" height="13" />
        <path d="M2.5 7.5h13M7.5 7.5v8" />
      </svg>
    )
  },
  {
    id: 'history',
    label: 'History',
    detail: 'Recent request results',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <circle cx="9" cy="9" r="6.5" />
        <path d="M9 5.5V9l2.5 2" />
      </svg>
    )
  },
  {
    id: 'sequences',
    label: 'Sequences',
    detail: 'Chained API tests',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <rect x="2.5" y="2.5" width="5" height="5" />
        <rect x="10.5" y="10.5" width="5" height="5" />
        <path d="M7.5 5h3.5v5.5" />
      </svg>
    )
  },
  {
    id: 'reports',
    label: 'Reports',
    detail: 'Sequence run results',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <path d="M3 15V8M9 15V3M15 15v-5" />
      </svg>
    )
  },
  {
    id: 'docs',
    label: 'Docs',
    detail: 'Local API documentation',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <path d="M3.5 3h7.5l3.5 3.5V15h-11V3z" />
        <path d="M6 8.5h6M6 11.5h4.5" />
      </svg>
    )
  },
  {
    id: 'streams',
    label: 'Streams',
    detail: 'WebSocket & SSE inspector',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
        <path d="M2.5 9h3l2-4.5 3 9 2-4.5h3" />
      </svg>
    )
  },
  {
    id: 'mock',
    label: 'Mock',
    detail: 'Built-in local HTTP mock server',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="2.5" y="3" width="13" height="5" rx="1.2" />
        <rect x="2.5" y="10" width="13" height="5" rx="1.2" />
        <circle cx="5.5" cy="5.5" r="0.8" fill="currentColor" stroke="none" />
        <circle cx="5.5" cy="12.5" r="0.8" fill="currentColor" stroke="none" />
      </svg>
    )
  },
  {
    id: 'grpc',
    label: 'gRPC',
    detail: 'gRPC Reflection & .proto client',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 6l-2 3 2 3M14 6l2 3-2 3M10.5 4.5l-3 9" />
      </svg>
    )
  },
  {
    id: 'settings',
    label: 'Settings',
    detail: 'Local preferences',
    icon: (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
        <path d="M2.5 5h13M2.5 9h13M2.5 13h13" />
        <rect x="5" y="3.5" width="3" height="3" fill="currentColor" />
        <rect x="10" y="7.5" width="3" height="3" fill="currentColor" />
        <rect x="6" y="11.5" width="3" height="3" fill="currentColor" />
      </svg>
    )
  }
]

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'An unexpected workspace error occurred.'
}

function App() {
  const [section, setSection] = useState<Section>('collections')
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('general')
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    if (typeof window === 'undefined') return 'dark'
    const stored =
      window.localStorage.getItem('perseid-theme') ??
      window.localStorage.getItem('forger-theme') ??
      window.localStorage.getItem('hubbro-theme')
    return stored === 'light' ? 'light' : 'dark'
  })
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null)
  const [workspace, setWorkspace] = useState<WorkspaceData | null>(null)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [runReports, setRunReports] = useState<RunReport[]>([])
  const [secretChanges, setSecretChanges] = useState<Record<string, string | null>>({})
  const [dirty, setDirty] = useState(false)
  const [dirtyRequestIds, setDirtyRequestIds] = useState<Set<string>>(() => new Set())
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [activePrompt, setActivePrompt] = useState<SequencePromptRequest | null>(null)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [pendingRequestId, setPendingRequestId] = useState<string | null>(null)
  const [mockCollectionId, setMockCollectionId] = useState<string | null>(null)
  const [openImportCounter, setOpenImportCounter] = useState(0)
  const [storageInfo, setStorageInfo] = useState<WorkspaceStorageInfo | null>(null)
  const [gitSyncStatus, setGitSyncStatus] = useState<GitSyncStatus | null>(null)
  const [gitSyncOpen, setGitSyncOpen] = useState(false)
  const gitPillAnchorRef = useRef<HTMLDivElement | null>(null)
  const [vaultStatus, setVaultStatus] = useState<VaultStatus>({ unlocked: false, hasPassphrase: false, secretCount: 0 })
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const workspaceRef = useRef<WorkspaceData | null>(null)
  const secretChangesRef = useRef<Record<string, string | null>>({})
  workspaceRef.current = workspace
  secretChangesRef.current = secretChanges

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    window.localStorage.setItem('perseid-theme', theme)
  }, [theme])

  useEffect(() => {
    let active = true
    if (!window.perseid) {
      setError('The Perseid desktop bridge is unavailable.')
      return () => { active = false }
    }

    Promise.all([window.perseid.getAppInfo(), window.perseid.getWorkspace()])
      .then(([info, data]) => {
        if (!active) return
        setAppInfo(info)
        setWorkspace(data)
      })
      .catch((reason: unknown) => {
        if (active) setError(errorMessage(reason))
      })
    window.perseid.getHistory()
      .then((entries) => { if (active) setHistory(entries) })
      .catch((reason: unknown) => { if (active) setError(errorMessage(reason)) })
    window.perseid.getRunReports()
      .then((reports) => { if (active) setRunReports(reports) })
      .catch((reason: unknown) => { if (active) setError(errorMessage(reason)) })

    window.perseid.getWorkspaceStorage?.()
      .then((info) => {
        if (!active) return
        setStorageInfo(info)
        if (info.mode === 'folder') {
          window.perseid.getGitSyncStatus?.({ fetch: false })
            .then((st) => { if (active) setGitSyncStatus(st) })
            .catch(() => { /* optional git sync status */ })
        }
      })
      .catch(() => { /* optional storage status */ })
    window.perseid.getVaultStatus?.()
      .then((status) => { if (active) setVaultStatus(status) })
      .catch(() => { /* optional vault status */ })

    const unsubscribePrompt = window.perseid.onSequencePrompt((promptRequest) => {
      if (active) setActivePrompt(promptRequest)
    })

    // Gentle non-blocking startup update check (silent if offline)
    const updateTimer = window.setTimeout(() => {
      if (!active || !window.perseid?.checkForUpdates) return
      window.perseid.checkForUpdates()
        .then((res) => {
          if (active && res.ok) setUpdateInfo(res)
        })
        .catch(() => { /* offline / local-first */ })
    }, 4000)

    return () => {
      active = false
      window.clearTimeout(updateTimer)
      unsubscribePrompt()
    }
  }, [])

  async function handleCheckForUpdates(): Promise<void> {
    if (!window.perseid?.checkForUpdates || checkingUpdate) return
    setCheckingUpdate(true)
    try {
      const res = await window.perseid.checkForUpdates()
      setUpdateInfo(res)
      if (res.ok && res.updateAvailable && res.latestVersion) {
        setNotice(`Update available: Perseid v${res.latestVersion}.`)
      } else if (res.ok) {
        setNotice(`Perseid v${res.currentVersion} is up to date.`)
      }
    } catch (reason) {
      setUpdateInfo({
        ok: false,
        currentVersion: appInfo?.version ?? '0.1.0',
        updateAvailable: false,
        error: errorMessage(reason)
      })
    } finally {
      setCheckingUpdate(false)
    }
  }

  function changeWorkspace(mutator: (draft: WorkspaceData) => void): void {
    setWorkspace((current) => {
      if (!current) return current
      const draft = structuredClone(current)
      mutator(draft)
      workspaceRef.current = draft
      return draft
    })
    setDirty(true)
    setNotice(null)
    setError(null)
  }

  function changeCollections(mutator: (collections: Collection[]) => void): void {
    changeWorkspace((draft) => { mutator(draft.collections) })
  }

  function changeEnvironments(mutator: (environments: Environment[]) => void): void {
    changeWorkspace((draft) => { mutator(draft.environments) })
  }

  function changeSettings(mutator: (settings: WorkspaceSettings) => void): void {
    changeWorkspace((draft) => { mutator(draft.settings) })
  }

  function changeSecret(id: string, value: string | null): void {
    setSecretChanges((current) => {
      const next = { ...current, [id]: value }
      secretChangesRef.current = next
      return next
    })
    setDirty(true)
    setNotice(null)
  }

  function updateEnvironmentVariable(key: string, value: string, options?: { secret?: boolean }): void {
    const trimmedKey = key.trim()
    if (!trimmedKey || !workspace) return

    let pendingSecret: { id: string; value: string } | null = null
    changeWorkspace((draft) => {
      let target = draft.environments.find((env) => env.id === draft.settings.activeEnvironmentId)
      if (!target) {
        if (draft.environments.length === 1) {
          target = draft.environments[0]
        } else {
          target = draft.environments.find((env) => env.name === 'Default')
          if (!target) {
            target = { id: createId(), name: 'Default', variables: [] }
            draft.environments.push(target)
          }
        }
        draft.settings.activeEnvironmentId = target.id
      }

      const existing = target.variables.find((entry) => entry.key.trim() === trimmedKey)
      if (existing) {
        existing.enabled = true
        if (existing.secret) {
          existing.value = value
          existing.hasValue = Boolean(value)
          pendingSecret = { id: existing.id, value }
        } else {
          existing.value = value
        }
      } else {
        const id = createId()
        const isSecret = options?.secret === true
        target.variables.push({
          id,
          key: trimmedKey,
          value,
          enabled: true,
          secret: isSecret,
          ...(isSecret ? { hasValue: Boolean(value) } : {})
        })
        if (isSecret) {
          pendingSecret = { id, value }
        }
      }
    })

    if (pendingSecret) {
      const secretUpdate: { id: string; value: string } = pendingSecret
      setSecretChanges((current) => ({ ...current, [secretUpdate.id]: secretUpdate.value }))
    }
  }

  function deleteEnvironment(id: string): void {
    changeWorkspace((draft) => {
      const index = draft.environments.findIndex((environment) => environment.id === id)
      if (index >= 0) draft.environments.splice(index, 1)
      if (draft.settings.activeEnvironmentId === id) draft.settings.activeEnvironmentId = null
    })
  }

  async function saveWorkspace(options?: { silent?: boolean }): Promise<WorkspaceData | null> {
    const currentWorkspace = workspaceRef.current
    if (!currentWorkspace || saving) return null
    setSaving(true)
    setError(null)
    if (!options?.silent) setNotice(null)
    try {
      const saved = await window.perseid.saveWorkspace({
        collections: currentWorkspace.collections,
        environments: currentWorkspace.environments,
        sequences: currentWorkspace.sequences,
        settings: currentWorkspace.settings,
        secretChanges: secretChangesRef.current
      })
      workspaceRef.current = saved
      secretChangesRef.current = {}
      setWorkspace(saved)
      setSecretChanges({})
      setDirty(false)
      setDirtyRequestIds(new Set())
      if (!options?.silent) setNotice(storageInfo?.mode === 'folder' ? 'Workspace synced to Git folder.' : 'Workspace saved locally.')
      window.perseid.getWorkspaceStorage?.()
        .then((info) => {
          setStorageInfo(info)
          if (info.mode === 'folder') {
            window.perseid.getGitSyncStatus?.({ fetch: false })
              .then((st) => setGitSyncStatus(st))
              .catch(() => { /* ignore */ })
          }
        })
        .catch(() => { /* ignore */ })
      window.perseid.getVaultStatus?.()
        .then((status) => setVaultStatus(status))
        .catch(() => { /* ignore */ })
      return saved
    } catch (reason) {
      setError(errorMessage(reason))
      return null
    } finally {
      setSaving(false)
    }
  }

  async function commitVaultChange(
    mutator: (environments: Environment[]) => void,
    secretPatch: Record<string, string | null>
  ): Promise<boolean> {
    const current = workspaceRef.current
    if (!current) return false
    const draft = structuredClone(current)
    mutator(draft.environments)
    const mergedSecrets = { ...secretChangesRef.current, ...secretPatch }
    setSaving(true)
    setError(null)
    try {
      const saved = await window.perseid.saveWorkspace({
        collections: draft.collections,
        environments: draft.environments,
        sequences: draft.sequences,
        settings: draft.settings,
        secretChanges: mergedSecrets
      })
      workspaceRef.current = saved
      secretChangesRef.current = {}
      setWorkspace(saved)
      setSecretChanges({})
      setDirty(false)
      setDirtyRequestIds(new Set())
      const status = await window.perseid.getVaultStatus()
      setVaultStatus(status)
      return true
    } catch (reason) {
      setError(errorMessage(reason))
      return false
    } finally {
      setSaving(false)
    }
  }

  const autoSaveFnRef = useRef<() => void>(() => {})
  autoSaveFnRef.current = () => {
    void saveWorkspace({ silent: true })
  }

  useEffect(() => {
    if (!workspace?.settings.autoSave || !dirty || saving) return
    const timer = window.setTimeout(() => {
      autoSaveFnRef.current()
    }, 900)
    return () => window.clearTimeout(timer)
  }, [workspace, dirty, saving])

  async function executeRequest(request: RequestDefinition, runId: string): Promise<ExecuteRequestResult> {
    const saved = await saveWorkspace()
    if (!saved) throw new Error('Save the workspace before sending this request.')
    const result = await window.perseid.executeRequest({ runId, request })
    const hasConfiguredScript = Boolean(request.scripts?.preRequest?.trim() || request.scripts?.postResponse?.trim())
    try {
      const [latestHistory, latestWorkspace] = await Promise.all([
        window.perseid.getHistory(),
        result.workspaceUpdated ? window.perseid.getWorkspace() : Promise.resolve(null)
      ])
      setHistory(latestHistory)
      if (latestWorkspace) {
        setWorkspace(latestWorkspace)
        setDirty(false)
        const changes = [
          ...(result.scriptResult?.preRequest?.changes ?? []),
          ...(result.scriptResult?.postResponse?.changes ?? [])
        ]
        const summary = changes.map((c) => `${c.action.toUpperCase()} ${c.key}`).join(', ')
        const envLabel = result.updatedEnvironmentName ? `"${result.updatedEnvironmentName}"` : 'active environment'
        setNotice(summary ? `Script updated ${envLabel}: ${summary}.` : `Environment ${envLabel} updated by script.`)
      }
      const scriptError = result.scriptResult?.postResponse?.error ?? result.scriptResult?.preRequest?.error
      if (scriptError) {
        setError(`Script error: ${scriptError}`)
      } else if (hasConfiguredScript && !result.cancelled && !result.scriptResult) {
        setError('Configured script did not return a result. Restart Perseid and try again.')
      }
    } catch (reason) {
      setError(errorMessage(reason))
    }
    if (result.historyError) setError(`Request completed, but history could not be saved: ${result.historyError}`)
    return result
  }

  async function cancelRequest(runId: string): Promise<void> {
    setActivePrompt((current) => (current?.runId === runId ? null : current))
    await window.perseid.cancelRequest(runId)
  }

  async function submitSequencePrompt(
    values: Record<string, string>,
    fileModes?: Record<string, FileEncodingMode>
  ): Promise<void> {
    if (!activePrompt) return
    const prompt = activePrompt
    setActivePrompt(null)
    await window.perseid.submitSequencePrompt({
      runId: prompt.runId,
      stepId: prompt.stepId,
      cancelled: false,
      values,
      ...(fileModes && Object.keys(fileModes).length > 0 ? { fileModes } : {})
    })
  }

  async function cancelSequencePrompt(): Promise<void> {
    if (!activePrompt) return
    const prompt = activePrompt
    setActivePrompt(null)
    await window.perseid.submitSequencePrompt({
      runId: prompt.runId,
      stepId: prompt.stepId,
      cancelled: true,
      values: {}
    })
  }

  async function executeSequence(
    sequenceId: string,
    runId: string,
    dataRows?: Array<Record<string, string>>,
    dataFilePath?: string,
    options?: {
      startStepIndex?: number
      endStepIndex?: number
      seedVariables?: Record<string, string>
    }
  ): Promise<RunReport> {
    const saved = await saveWorkspace()
    if (!saved) throw new Error('Save the workspace before running this sequence.')
    const report = await window.perseid.executeSequence({
      runId,
      sequenceId,
      ...(dataRows && dataRows.length > 0 ? { dataRows } : {}),
      ...(dataFilePath ? { dataFilePath } : {}),
      ...(options?.startStepIndex !== undefined ? { startStepIndex: options.startStepIndex } : {}),
      ...(options?.endStepIndex !== undefined ? { endStepIndex: options.endStepIndex } : {}),
      ...(options?.seedVariables && Object.keys(options.seedVariables).length > 0
        ? { seedVariables: options.seedVariables }
        : {})
    })
    try {
      setRunReports(await window.perseid.getRunReports())
      setHistory(await window.perseid.getHistory())
    } catch (reason) {
      setError(errorMessage(reason))
    }
    if (report.persistenceError) setError(`Sequence completed, but its report could not be saved: ${report.persistenceError}`)
    return report
  }

  function applyWorkspaceReload(result: WorkspaceReloadResult, message?: string): void {
    setWorkspace(result.workspace)
    setStorageInfo(result.storage)
    setSecretChanges({})
    setDirty(false)
    setDirtyRequestIds(new Set())
    setError(null)
    if (message) setNotice(message)
  }

  function handleGitStatusSync(status: GitSyncStatus): void {
    setGitSyncStatus(status)
    setStorageInfo((current) => {
      if (!current || current.mode !== 'folder') return current
      return {
        ...current,
        isGitRepo: status.isGitRepo,
        gitBranch: status.branch ?? current.gitBranch,
        gitChangedFiles: status.changes.length
      }
    })
  }

  async function switchWorkspaceStorage(input: SwitchWorkspaceStorageInput): Promise<void> {
    if (!window.perseid?.switchWorkspaceStorage) return
    const result = await window.perseid.switchWorkspaceStorage(input)
    setGitSyncOpen(false)
    setGitSyncStatus(null)
    applyWorkspaceReload(
      result,
      result.storage.mode === 'folder'
        ? `Linked Git workspace folder: ${result.storage.folderPath}`
        : 'Switched back to local AppData workspace.'
    )
    if (result.storage.mode === 'folder') {
      window.perseid.getGitSyncStatus?.({ fetch: false })
        .then((st) => setGitSyncStatus(st))
        .catch(() => { /* ignore */ })
    }
    const [nextHistory, nextReports] = await Promise.all([
      window.perseid.getHistory(),
      window.perseid.getRunReports()
    ])
    setHistory(nextHistory)
    setRunReports(nextReports)
  }

  async function reloadWorkspaceStorage(): Promise<void> {
    if (!window.perseid?.reloadWorkspaceStorage) return
    const result = await window.perseid.reloadWorkspaceStorage()
    applyWorkspaceReload(result, 'Reloaded workspace from disk.')
    if (result.storage.mode === 'folder') {
      window.perseid.getGitSyncStatus?.({ fetch: false })
        .then((st) => setGitSyncStatus(st))
        .catch(() => { /* ignore */ })
    }
  }

  async function clearHistory(): Promise<void> {
    try {
      await window.perseid.clearHistory()
      setHistory([])
      setNotice('Request history cleared.')
      setError(null)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }

  async function clearRunReports(): Promise<void> {
    try {
      await window.perseid.clearRunReports()
      setRunReports([])
      setNotice('Sequence reports cleared.')
      setError(null)
    } catch (reason) {
      setError(errorMessage(reason))
    }
  }

  const saveShortcutRef = useRef<() => void>(() => {})
  saveShortcutRef.current = () => {
    if (!workspace || saving) return
    if (!dirty) {
      setNotice('All changes are already saved.')
      return
    }
    void saveWorkspace()
  }

  function openRequestInCollections(requestId: string): void {
    setSection('collections')
    setPendingRequestId(requestId)
  }

  function saveHistoryRequestToCollection(request: RequestDefinition): void {
    const copy = cloneRequest(request)
    copy.name = request.name || `${request.method} ${request.url}`
    changeCollections((draft) => {
      let target = draft.find((col) => col.name === 'Saved from History') ?? draft[0]
      if (!target) {
        target = createCollection()
        target.name = 'Saved from History'
        draft.push(target)
      }
      target.requests.push(copy)
    })
    openRequestInCollections(copy.id)
    setNotice(`Saved "${copy.name}" to collection.`)
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        saveShortcutRef.current()
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPaletteOpen((current) => !current)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  const activeNav = navigation.find((item) => item.id === section)
  const activeSectionLabel = section === 'vault' ? 'Secret Vault' : activeNav?.label

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <div className="brand">
            <img
              className="brand-logo"
              src={theme === 'light' ? perseidHorizontalColor : perseidHorizontalDark}
              alt="Perseid"
              width={96}
              height={28}
              draggable={false}
            />
          </div>
          <div className="topbar-title">
            <h1>{activeSectionLabel}</h1>
            {storageInfo?.mode === 'folder' && (
              <div className="git-topbar-anchor" ref={gitPillAnchorRef}>
                <div className={`git-topbar-pill ${gitSyncOpen ? 'is-open' : ''}`}>
                  <button
                    type="button"
                    className="git-topbar-link"
                    aria-expanded={gitSyncOpen}
                    aria-haspopup="dialog"
                    title={`${storageInfo.path} · Click for Git Pull, Commit & Push`}
                    onClick={() => setGitSyncOpen((open) => !open)}
                  >
                    <span>Git</span>
                    <strong>{gitSyncStatus?.branch ?? storageInfo.gitBranch ?? 'folder'}</strong>
                    {gitSyncStatus && gitSyncStatus.behind > 0 && (
                      <span className="git-sync-pill-delta is-behind" title={`${gitSyncStatus.behind} commit(s) behind`}>
                        ↓{gitSyncStatus.behind}
                      </span>
                    )}
                    {gitSyncStatus && gitSyncStatus.ahead > 0 && (
                      <span className="git-sync-pill-delta is-ahead" title={`${gitSyncStatus.ahead} commit(s) ahead`}>
                        ↑{gitSyncStatus.ahead}
                      </span>
                    )}
                    {(gitSyncStatus ? gitSyncStatus.changes.length : (storageInfo.gitChangedFiles ?? 0)) > 0 && (
                      <span className="git-dirty-count">
                        {gitSyncStatus ? gitSyncStatus.changes.length : storageInfo.gitChangedFiles}
                      </span>
                    )}
                    <span className="git-topbar-caret" aria-hidden="true">▾</span>
                  </button>
                  <button
                    type="button"
                    className="git-topbar-reload"
                    title="Reload YAML files from disk (after git pull / branch switch)"
                    onClick={() => { void reloadWorkspaceStorage() }}
                  >
                    ↻
                  </button>
                </div>
                <GitSyncPopover
                  open={gitSyncOpen}
                  anchorRef={gitPillAnchorRef}
                  hasUnsavedChanges={dirty}
                  savingWorkspace={saving}
                  initialStatus={gitSyncStatus}
                  onClose={() => setGitSyncOpen(false)}
                  onSaveWorkspace={async () => { await saveWorkspace({ silent: true }) }}
                  onApplyReload={(reloaded) => applyWorkspaceReload(reloaded)}
                  onStatusSync={handleGitStatusSync}
                  onOpenGitSettings={() => {
                    setSettingsTab('git')
                    setSection('settings')
                  }}
                  onNotify={(message) => {
                    setError(null)
                    setNotice(message)
                  }}
                />
              </div>
            )}
          </div>
        </div>
        <div className="topbar-actions">
          {updateInfo?.ok && updateInfo.updateAvailable && updateInfo.latestVersion && (
            <button
              type="button"
              className="update-topbar-pill"
              title={`Perseid v${updateInfo.latestVersion} is available — click to view details`}
              onClick={() => {
                setSettingsTab('general')
                setSection('settings')
              }}
            >
              ↑ Update v{updateInfo.latestVersion}
            </button>
          )}
          <button
            type="button"
            className="palette-trigger"
            title="Open command palette (Ctrl+K)"
            onClick={() => setPaletteOpen(true)}
          >
            <span>Quick jump…</span>
            <kbd className="kbd-chip">Ctrl+K</kbd>
          </button>
          {workspace && workspace.environments.length > 0 && (
            <label className="environment-picker">
              <span>Environment</span>
              <select
                value={workspace.settings.activeEnvironmentId ?? ''}
                onChange={(event) => {
                  const value = event.target.value || null
                  changeSettings((settings) => { settings.activeEnvironmentId = value })
                }}
              >
                <option value="">No environment</option>
                {workspace.environments.map((environment) => (
                  <option value={environment.id} key={environment.id}>{environment.name}</option>
                ))}
              </select>
            </label>
          )}
          <button
            type="button"
            className="theme-toggle"
            aria-pressed={theme === 'dark'}
            onClick={() => setTheme((current) => current === 'dark' ? 'light' : 'dark')}
          >
            <span aria-hidden="true" className="theme-toggle-mark">{theme === 'dark' ? '◑' : '◐'}</span>
            {theme === 'dark' ? 'Light mode' : 'Dark mode'}
          </button>
          <span className={`save-state ${dirty ? 'unsaved' : ''}`} role="status">
            {dirty ? 'Unsaved' : 'Saved'}
          </span>
          <button
            type="button"
            className={`button save-button ${dirty ? '' : 'button-secondary'}`}
            title="Save workspace (Ctrl+S)"
            disabled={!workspace || !dirty || saving}
            onClick={() => { void saveWorkspace() }}
          >
            {saving ? 'Saving…' : 'Save workspace'}
          </button>
        </div>
      </header>

      <div className="app-body">
        <aside className="sidebar">
          <nav className="navigation" aria-label="Workspace sections">
            {navigation.map((item) => (
              <button
                type="button"
                className={`nav-item ${section === item.id ? 'active' : ''}`}
                key={item.id}
                aria-current={section === item.id ? 'page' : undefined}
                title={item.detail}
                onClick={() => setSection(item.id)}
              >
                <span className="nav-icon">{item.icon}</span>
                <span className="nav-text">{item.label}</span>
              </button>
            ))}
          </nav>
          <div className="sidebar-footer">
            <button
              type="button"
              className={`vault-footer-btn ${vaultStatus.unlocked ? 'unlocked' : 'locked'}${section === 'vault' ? ' active' : ''}`}
              aria-current={section === 'vault' ? 'page' : undefined}
              title={vaultStatus.unlocked ? 'Secret Vault (Unlocked)' : 'Secret Vault (Locked)'}
              onClick={() => setSection('vault')}
            >
              <svg width="14" height="14" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.75" aria-hidden="true">
                <rect x="3.5" y="8" width="11" height="7.5" rx="1.5" />
                {vaultStatus.unlocked ? (
                  <path d="M6 8V5.5a3 3 0 0 1 5.6-1.5" />
                ) : (
                  <path d="M6 8V5.75a3 3 0 0 1 6 0V8" />
                )}
              </svg>
              <span>Vault</span>
            </button>
            <button
              type="button"
              className="local-status local-status-btn"
              title={
                storageInfo?.mode === 'folder'
                  ? 'Open Git Sync (Pull, Commit & Push)'
                  : 'Link a Git folder workspace in Settings'
              }
              onClick={() => {
                if (storageInfo?.mode === 'folder') {
                  setGitSyncOpen((open) => !open)
                } else {
                  setSettingsTab('git')
                  setSection('settings')
                }
              }}
            >
              {storageInfo?.mode === 'folder'
                ? `Git${gitSyncStatus?.branch ?? storageInfo.gitBranch ? ` · ${gitSyncStatus?.branch ?? storageInfo.gitBranch}` : ' folder'}`
                : 'Local only'}
            </button>
            {appInfo && <small>v{appInfo.version}</small>}
          </div>
        </aside>

        <div className="workspace-shell">
          {(error || notice) && (
            <div className={`message-bar ${error ? 'error' : 'success'}`} role={error ? 'alert' : 'status'}>
              <span>{error ?? notice}</span>
              <button type="button" aria-label="Dismiss message" onClick={() => { setError(null); setNotice(null) }}>×</button>
            </div>
          )}

          <main className="workspace-main">
            {!workspace ? (
              <div className="empty-state loading-state">
                <h2>{error ? 'Workspace unavailable' : 'Opening your workspace'}</h2>
                <p>{error ? 'Fix the storage error shown above, then reload the application.' : 'Loading local collections, environments, and settings…'}</p>
                {error && <button type="button" className="button" onClick={() => window.location.reload()}>Reload</button>}
              </div>
            ) : (
              <>
                <div className="workspace-section-keepalive" hidden={section !== 'collections'}>
                  <CollectionsView
                    collections={workspace.collections}
                    requestTimeoutMs={workspace.settings.requestTimeoutMs}
                    activeEnvironment={workspace.environments.find((environment) => environment.id === workspace.settings.activeEnvironmentId)}
                    isActive={section === 'collections'}
                    dirtyRequestIds={dirtyRequestIds}
                    pendingRequestId={pendingRequestId}
                    openImportCounter={openImportCounter}
                    onConsumePendingRequest={() => setPendingRequestId(null)}
                    onMarkRequestDirty={(requestId) => {
                      setDirtyRequestIds((current) => {
                        if (current.has(requestId)) return current
                        const next = new Set(current)
                        next.add(requestId)
                        return next
                      })
                    }}
                    onChange={changeCollections}
                    onSend={executeRequest}
                    onCancel={(runId) => { void cancelRequest(runId) }}
                    onUpdateVariable={updateEnvironmentVariable}
                    onNotify={(message) => {
                      setError(null)
                      setNotice(message)
                    }}
                    onOpenMockServer={(colId) => {
                      setMockCollectionId(colId)
                      setSection('mock')
                    }}
                  />
                </div>
                <div className="workspace-section-keepalive" hidden={section !== 'sequences'}>
                  <SequencesView
                    sequences={workspace.sequences}
                    collections={workspace.collections}
                    activeEnvironment={workspace.environments.find((environment) => environment.id === workspace.settings.activeEnvironmentId)}
                    isActive={section === 'sequences'}
                    onChange={(mutator) => changeWorkspace((draft) => { mutator(draft.sequences) })}
                    onRun={executeSequence}
                    onCancel={(runId) => { void cancelRequest(runId) }}
                    onSaveWorkspace={() => saveWorkspace({ silent: true })}
                    onOpenReports={() => setSection('reports')}
                    onOpenRequest={openRequestInCollections}
                  />
                </div>
                {section === 'environments' ? (
                  <EnvironmentsView
                    environments={workspace.environments}
                    activeEnvironmentId={workspace.settings.activeEnvironmentId}
                    vaultUnlocked={vaultStatus.unlocked}
                    onOpenVault={() => setSection('vault')}
                    onChange={changeEnvironments}
                    onDelete={deleteEnvironment}
                    onSecretChange={changeSecret}
                  />
                ) : section === 'vault' ? (
                  <VaultView
                    environments={workspace.environments}
                    vaultStatus={vaultStatus}
                    onVaultStatusChange={setVaultStatus}
                    onCommitVaultChange={commitVaultChange}
                    onNotify={(message) => {
                      setError(null)
                      setNotice(message)
                    }}
                  />
                ) : section === 'history' ? (
                  <HistoryView
                    entries={history}
                    onClear={() => { void clearHistory() }}
                    onReplay={executeRequest}
                    onSaveToCollection={saveHistoryRequestToCollection}
                  />
                ) : section === 'reports' ? (
                  <ReportsView reports={runReports} onClear={() => { void clearRunReports() }} />
                ) : section === 'docs' ? (
                  <DocsView
                    collections={workspace.collections}
                    activeEnvironment={workspace.environments.find((environment) => environment.id === workspace.settings.activeEnvironmentId)}
                    onOpenRequest={openRequestInCollections}
                  />
                ) : section === 'streams' ? (
                  <RealtimeView />
                ) : section === 'mock' ? (
                  <MockServerView
                    collections={workspace.collections}
                    initialCollectionId={mockCollectionId}
                    onSaveWorkspace={() => saveWorkspace({ silent: true })}
                    onNotify={(message) => {
                      setError(null)
                      setNotice(message)
                    }}
                  />
                ) : section === 'grpc' ? (
                  <GrpcView
                    environment={workspace.environments.find((environment) => environment.id === workspace.settings.activeEnvironmentId)}
                    onUpdateVariable={updateEnvironmentVariable}
                    onNotify={(message) => {
                      setError(null)
                      setNotice(message)
                    }}
                  />
                ) : section === 'settings' ? (
                  <SettingsView
                    settings={workspace.settings}
                    environments={workspace.environments}
                    appVersion={appInfo?.version ?? '0.1.0'}
                    updateInfo={updateInfo}
                    checkingUpdate={checkingUpdate}
                    onCheckUpdates={handleCheckForUpdates}
                    storageName={
                      storageInfo?.mode === 'folder'
                        ? 'Git-native YAML folder / schema v1'
                        : 'workspace.json / schema v1'
                    }
                    storageInfo={storageInfo}
                    hasUnsavedChanges={dirty}
                    initialTab={settingsTab}
                    onChange={changeSettings}
                    onSwitchStorage={switchWorkspaceStorage}
                    onReloadStorage={reloadWorkspaceStorage}
                    onOpenGitSync={() => setGitSyncOpen(true)}
                  />
                ) : null}
              </>
            )}
          </main>
        </div>
      </div>

      {workspace && (
        <CommandPalette
          open={paletteOpen}
          collections={workspace.collections}
          environments={workspace.environments}
          activeEnvironmentId={workspace.settings.activeEnvironmentId}
          sequences={workspace.sequences}
          theme={theme}
          onClose={() => setPaletteOpen(false)}
          onOpenRequest={openRequestInCollections}
          onNavigate={(next) => setSection(next)}
          onOpenMcpSettings={() => {
            setSettingsTab('mcp')
            setSection('settings')
          }}
          onSelectEnvironment={(envId) => {
            changeSettings((settings) => { settings.activeEnvironmentId = envId })
          }}
          onToggleTheme={() => setTheme((current) => current === 'dark' ? 'light' : 'dark')}
          onOpenImport={() => {
            setSection('collections')
            setOpenImportCounter((c) => c + 1)
          }}
          onSaveWorkspace={() => { void saveWorkspace() }}
        />
      )}

      {activePrompt && (
        <SequencePromptModal
          prompt={activePrompt}
          onSubmit={(values, fileModes) => { void submitSequencePrompt(values, fileModes) }}
          onCancel={() => { void cancelSequencePrompt() }}
        />
      )}
    </div>
  )
}

export default App
