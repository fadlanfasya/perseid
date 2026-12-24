import { useEffect, useMemo, useState } from 'react'
import type { CookieEntry, Environment, WorkspaceSettings } from '../../shared/domain'
import type {
  McpServerInfoSnapshot,
  McpServerTestResult,
  PickWorkspaceFolderResult,
  SwitchWorkspaceStorageInput,
  UpdateCheckResult,
  WorkspaceStorageInfo
} from '../../shared/ipc'
import {
  buildMcpClientConfig,
  collectSecretKeysForEnvironment,
  type McpClientFormat
} from '../../shared/mcp-config'

export type SettingsTab = 'general' | 'git' | 'network' | 'mcp'

type McpCatalogFilter = 'all' | 'inspect' | 'execute' | 'manage' | 'resources'

interface SettingsViewProps {
  settings: WorkspaceSettings
  environments: Environment[]
  appVersion?: string
  updateInfo?: UpdateCheckResult | null
  checkingUpdate?: boolean
  onCheckUpdates?: () => Promise<void>
  storageName: string
  storageInfo?: WorkspaceStorageInfo | null
  hasUnsavedChanges?: boolean
  initialTab?: SettingsTab
  onChange: (mutator: (settings: WorkspaceSettings) => void) => void
  onSwitchStorage?: (input: SwitchWorkspaceStorageInput) => Promise<void>
  onReloadStorage?: () => Promise<void>
  onOpenGitSync?: () => void
}

const CLIENT_FORMAT_OPTIONS: { id: McpClientFormat; label: string; hint: string }[] = [
  {
    id: 'standard',
    label: 'Standard JSON',
    hint: 'Works with Claude Desktop, Cursor, Windsurf, Antigravity, and other mcpServers clients.'
  },
  {
    id: 'vscode',
    label: 'VS Code',
    hint: 'Paste into .vscode/mcp.json or your VS Code user MCP settings.'
  },
  {
    id: 'claude-cli',
    label: 'Claude Code CLI',
    hint: 'Run in your terminal to register Perseid as a stdio MCP server.'
  }
]

export function SettingsView({
  settings,
  environments,
  appVersion = '0.1.0',
  updateInfo,
  checkingUpdate = false,
  onCheckUpdates,
  storageName,
  storageInfo,
  hasUnsavedChanges = false,
  initialTab = 'general',
  onChange,
  onSwitchStorage,
  onReloadStorage,
  onOpenGitSync
}: SettingsViewProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab)
  const [cookies, setCookies] = useState<CookieEntry[]>([])
  const [cookieStatus, setCookieStatus] = useState<string | null>(null)
  const [gitBusy, setGitBusy] = useState(false)
  const [gitError, setGitError] = useState<string | null>(null)
  const [pendingFolder, setPendingFolder] = useState<PickWorkspaceFolderResult | null>(null)

  const [mcpInfo, setMcpInfo] = useState<McpServerInfoSnapshot | null>(null)
  const [mcpLoading, setMcpLoading] = useState(false)
  const [mcpError, setMcpError] = useState<string | null>(null)
  const [mcpTestResult, setMcpTestResult] = useState<McpServerTestResult | null>(null)
  const [mcpTesting, setMcpTesting] = useState(false)

  const [clientFormat, setClientFormat] = useState<McpClientFormat>('standard')
  const [mcpEnvId, setMcpEnvId] = useState<string>('')
  const [includeWorkspaceArg, setIncludeWorkspaceArg] = useState(true)
  const [includeProxyArg, setIncludeProxyArg] = useState(Boolean(settings.proxyUrl?.trim()))
  const [includeInsecureArg, setIncludeInsecureArg] = useState(Boolean(settings.allowInsecureTls))
  const [includeSecretPlaceholders, setIncludeSecretPlaceholders] = useState(true)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [catalogFilter, setCatalogFilter] = useState<McpCatalogFilter>('all')
  const [catalogQuery, setCatalogQuery] = useState('')

  useEffect(() => {
    setActiveTab(initialTab)
  }, [initialTab])

  async function refreshCookies() {
    if (!window.perseid?.getCookies) return
    try {
      setCookies(await window.perseid.getCookies())
      setCookieStatus(null)
    } catch {
      setCookieStatus('Unable to read session cookies.')
    }
  }

  async function clearAllCookies() {
    if (!window.perseid?.clearCookies) return
    try {
      await window.perseid.clearCookies()
      setCookies([])
      setCookieStatus('Cleared all session cookies.')
    } catch {
      setCookieStatus('Unable to clear session cookies.')
    }
  }

  async function refreshMcpInfo() {
    if (!window.perseid?.getMcpInfo) return
    setMcpLoading(true)
    setMcpError(null)
    try {
      setMcpInfo(await window.perseid.getMcpInfo())
    } catch (error) {
      setMcpError(error instanceof Error ? error.message : 'Unable to load MCP server information.')
    } finally {
      setMcpLoading(false)
    }
  }

  async function runMcpTest() {
    if (!window.perseid?.testMcpServer) return
    setMcpTesting(true)
    try {
      const result = await window.perseid.testMcpServer()
      setMcpTestResult(result)
      await refreshMcpInfo()
    } catch (error) {
      setMcpTestResult({
        ok: false,
        durationMs: 0,
        error: error instanceof Error ? error.message : 'MCP health check failed.'
      })
    } finally {
      setMcpTesting(false)
    }
  }

  async function copyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current))
      }, 1800)
    } catch {
      setCopiedKey(null)
    }
  }

  async function handlePickGitFolder() {
    if (!window.perseid?.pickWorkspaceFolder || !onSwitchStorage) return
    setGitError(null)
    try {
      const picked = await window.perseid.pickWorkspaceFolder()
      if (picked.cancelled || !picked.folderPath) return
      if (picked.hasManifest) {
        if (hasUnsavedChanges && !window.confirm('You have unsaved changes. Switch to this Git workspace folder anyway?')) {
          return
        }
        setGitBusy(true)
        setPendingFolder(null)
        await onSwitchStorage({ mode: 'folder', folderPath: picked.folderPath })
        await refreshMcpInfo()
      } else {
        setPendingFolder(picked)
      }
    } catch (error) {
      setGitError(error instanceof Error ? error.message : 'Unable to open Git workspace folder.')
    } finally {
      setGitBusy(false)
    }
  }

  async function handleConfirmInitFolder(exportCurrent: boolean) {
    if (!pendingFolder?.folderPath || !onSwitchStorage) return
    setGitError(null)
    setGitBusy(true)
    try {
      await onSwitchStorage({
        mode: 'folder',
        folderPath: pendingFolder.folderPath,
        exportCurrent
      })
      setPendingFolder(null)
      await refreshMcpInfo()
    } catch (error) {
      setGitError(error instanceof Error ? error.message : 'Unable to initialize Git workspace folder.')
    } finally {
      setGitBusy(false)
    }
  }

  async function handleOpenRecentFolder(folderPath: string) {
    if (!onSwitchStorage) return
    if (hasUnsavedChanges && !window.confirm('You have unsaved changes. Switch workspace anyway?')) return
    setGitError(null)
    setGitBusy(true)
    try {
      setPendingFolder(null)
      await onSwitchStorage({ mode: 'folder', folderPath })
      await refreshMcpInfo()
    } catch (error) {
      setGitError(error instanceof Error ? error.message : 'Unable to switch to recent folder.')
    } finally {
      setGitBusy(false)
    }
  }

  async function handleSwitchToLocal() {
    if (!onSwitchStorage) return
    if (hasUnsavedChanges && !window.confirm('You have unsaved changes. Switch back to local AppData workspace anyway?')) return
    setGitError(null)
    setGitBusy(true)
    try {
      setPendingFolder(null)
      await onSwitchStorage({ mode: 'local' })
      await refreshMcpInfo()
    } catch (error) {
      setGitError(error instanceof Error ? error.message : 'Unable to switch to local workspace.')
    } finally {
      setGitBusy(false)
    }
  }

  async function handleReloadFolder() {
    if (!onReloadStorage) return
    if (hasUnsavedChanges && !window.confirm('Reloading from disk will discard unsaved edits in memory. Continue?')) return
    setGitError(null)
    setGitBusy(true)
    try {
      await onReloadStorage()
    } catch (error) {
      setGitError(error instanceof Error ? error.message : 'Unable to reload workspace from disk.')
    } finally {
      setGitBusy(false)
    }
  }

  useEffect(() => {
    void refreshCookies()
    void refreshMcpInfo()
  }, [])

  const cookieJarEnabled = settings.enableCookieJar !== false

  const selectedEnv = useMemo(
    () => environments.find((env) => env.id === mcpEnvId),
    [environments, mcpEnvId]
  )

  const detectedSecretKeys = useMemo(
    () => collectSecretKeysForEnvironment(environments, mcpEnvId || null, settings.activeEnvironmentId),
    [environments, mcpEnvId, settings.activeEnvironmentId]
  )

  const generatedConfig = useMemo(() => {
    if (!mcpInfo) return ''
    return buildMcpClientConfig(clientFormat, {
      cliScriptPath: mcpInfo.cliScriptPath,
      workspacePath: mcpInfo.workspacePath,
      nodeCommand: mcpInfo.nodeCommand,
      includeWorkspaceArg,
      environmentName: selectedEnv?.name,
      proxyUrl: includeProxyArg ? settings.proxyUrl?.trim() : undefined,
      allowInsecureTls: includeInsecureArg,
      secretKeys: includeSecretPlaceholders ? detectedSecretKeys : []
    })
  }, [
    mcpInfo,
    clientFormat,
    includeWorkspaceArg,
    selectedEnv,
    includeProxyArg,
    settings.proxyUrl,
    includeInsecureArg,
    includeSecretPlaceholders,
    detectedSecretKeys
  ])

  const filteredTools = useMemo(() => {
    if (!mcpInfo) return []
    const needle = catalogQuery.trim().toLowerCase()
    return mcpInfo.tools.filter((tool) => {
      if (catalogFilter !== 'all' && catalogFilter !== 'resources' && tool.category !== catalogFilter) {
        return false
      }
      if (!needle) return true
      return (
        tool.name.toLowerCase().includes(needle) ||
        tool.title.toLowerCase().includes(needle) ||
        tool.description.toLowerCase().includes(needle)
      )
    })
  }, [mcpInfo, catalogFilter, catalogQuery])

  const filteredResources = useMemo(() => {
    if (!mcpInfo) return []
    const needle = catalogQuery.trim().toLowerCase()
    if (!needle) return mcpInfo.resources
    return mcpInfo.resources.filter(
      (res) =>
        res.uri.toLowerCase().includes(needle) ||
        res.name.toLowerCase().includes(needle) ||
        res.description.toLowerCase().includes(needle)
    )
  }, [mcpInfo, catalogQuery])

  const selectedFormatMeta = CLIENT_FORMAT_OPTIONS.find((item) => item.id === clientFormat) ?? CLIENT_FORMAT_OPTIONS[0]

  return (
    <div className="settings-page">
      <div className="settings-intro">
        <h2>Workspace settings</h2>
        <p>Local request behavior, workflow preferences, cookies, TLS/proxy controls, and MCP server setup.</p>
        <div className="settings-tabs" role="tablist" aria-label="Settings sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'general'}
            className={`settings-tab ${activeTab === 'general' ? 'active' : ''}`}
            onClick={() => setActiveTab('general')}
          >
            General
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'git'}
            className={`settings-tab ${activeTab === 'git' ? 'active' : ''}`}
            onClick={() => setActiveTab('git')}
          >
            Git Workspace
            {storageInfo?.mode === 'folder' && (
              <span className="mcp-tab-dot ready" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'network'}
            className={`settings-tab ${activeTab === 'network' ? 'active' : ''}`}
            onClick={() => setActiveTab('network')}
          >
            Network &amp; Cookies
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'mcp'}
            className={`settings-tab ${activeTab === 'mcp' ? 'active' : ''}`}
            onClick={() => setActiveTab('mcp')}
          >
            MCP Server
            {mcpInfo && (
              <span className={`mcp-tab-dot ${mcpInfo.cliScriptExists ? 'ready' : 'warn'}`} aria-hidden="true" />
            )}
          </button>
        </div>
      </div>

      {activeTab === 'general' && (
        <>
          <section className="settings-card">
            <h3>Workflow and retention</h3>
            <div className="settings-fields">
              <label className="field">
                <span>Default request timeout (ms)</span>
                <input
                  type="number"
                  min={1000}
                  max={300000}
                  step={1000}
                  value={settings.requestTimeoutMs}
                  onChange={(event) => {
                    const value = event.target.valueAsNumber
                    if (!Number.isNaN(value)) onChange((draft) => { draft.requestTimeoutMs = value })
                  }}
                />
                <small>From 1,000 to 300,000 milliseconds.</small>
              </label>
              <label className="field">
                <span>Request history limit</span>
                <input
                  type="number"
                  min={0}
                  max={10000}
                  value={settings.historyLimit}
                  onChange={(event) => {
                    const value = event.target.valueAsNumber
                    if (!Number.isNaN(value)) onChange((draft) => { draft.historyLimit = value })
                  }}
                />
                <small>Set to 0 to disable retained request history.</small>
              </label>
              <label className="field">
                <span>Sequence report retention</span>
                <input
                  type="number"
                  min={0}
                  max={10000}
                  value={settings.reportRetention}
                  onChange={(event) => {
                    const value = event.target.valueAsNumber
                    if (!Number.isNaN(value)) onChange((draft) => { draft.reportRetention = value })
                  }}
                />
                <small>Maximum saved reports retained per sequence.</small>
              </label>
            </div>

            <div className="settings-toggles">
              <label className="settings-toggle-row">
                <input
                  type="checkbox"
                  checked={Boolean(settings.autoSave)}
                  onChange={(event) => {
                    const checked = event.target.checked
                    onChange((draft) => { draft.autoSave = checked })
                  }}
                />
                <div>
                  <strong>Auto-save workspace changes</strong>
                  <small>Automatically writes local changes shortly after editing without pressing Ctrl+S.</small>
                </div>
              </label>
            </div>
          </section>

          <section className="settings-card storage-card">
            <div>
              <h3>{storageName}</h3>
              <p>
                {storageInfo?.mode === 'folder'
                  ? 'Git-native YAML folder workspace. One YAML file per request, environment, and sequence; secrets stay OS-encrypted locally.'
                  : 'Versioned JSON, temporary-file writes, and atomic replacement. Secret values use OS-backed encryption.'}
              </p>
            </div>
            <span className="active-badge">{storageInfo?.mode === 'folder' ? 'Git folder' : 'Local only'}</span>
          </section>

          <section className="settings-card settings-update-card">
            <div className="settings-card-head">
              <div>
                <h3>Software updates</h3>
                <p>Current version: <strong>v{appVersion}</strong> · Checks GitHub Releases without sending workspace data.</p>
              </div>
              <div className="button-row">
                <button
                  type="button"
                  className="button button-small button-secondary"
                  disabled={checkingUpdate || !onCheckUpdates}
                  onClick={() => { void onCheckUpdates?.() }}
                >
                  {checkingUpdate ? 'Checking…' : 'Check for updates'}
                </button>
                {updateInfo?.ok && updateInfo.updateAvailable && updateInfo.downloadUrl && (
                  <button
                    type="button"
                    className="button button-small"
                    onClick={() => {
                      const target = updateInfo.downloadUrl || updateInfo.releaseUrl
                      if (!target) return
                      if (window.perseid?.openExternalUrl) {
                        void window.perseid.openExternalUrl(target)
                      } else {
                        window.open(target, '_blank', 'noopener,noreferrer')
                      }
                    }}
                  >
                    Download v{updateInfo.latestVersion}
                  </button>
                )}
              </div>
            </div>

            {updateInfo && (
              updateInfo.error ? (
                <div className="settings-update-status is-error" role="alert">
                  {updateInfo.error}
                </div>
              ) : updateInfo.updateAvailable ? (
                <div className="settings-update-status is-available" role="status">
                  <div className="settings-update-status-row">
                    <strong>New version available: v{updateInfo.latestVersion}</strong>
                    {updateInfo.releaseUrl && (
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        onClick={() => {
                          if (window.perseid?.openExternalUrl) {
                            void window.perseid.openExternalUrl(updateInfo.releaseUrl!)
                          } else {
                            window.open(updateInfo.releaseUrl, '_blank', 'noopener,noreferrer')
                          }
                        }}
                      >
                        Release notes
                      </button>
                    )}
                  </div>
                  {updateInfo.notes && (
                    <pre className="settings-update-notes">{updateInfo.notes}</pre>
                  )}
                </div>
              ) : (
                <div className="settings-update-status is-ok" role="status">
                  You&apos;re up to date (v{updateInfo.currentVersion}).
                </div>
              )
            )}
          </section>
        </>
      )}

      {activeTab === 'git' && (
        <>
          <section className="settings-card">
            <div className="settings-card-head">
              <div>
                <div className="mcp-title-row">
                  <h3>Git-Native Folder Workspace</h3>
                  <span className={`mcp-status-pill ${storageInfo?.mode === 'folder' ? 'ready' : 'warn'}`}>
                    {storageInfo?.mode === 'folder' ? 'Folder linked' : 'Local AppData'}
                  </span>
                  {storageInfo?.mode === 'folder' && storageInfo.gitBranch && (
                    <span className="mcp-badge inspect">branch: {storageInfo.gitBranch}</span>
                  )}
                  {storageInfo?.mode === 'folder' && storageInfo.isGitRepo && storageInfo.gitChangedFiles !== undefined && (
                    <span className={`mcp-badge ${storageInfo.gitChangedFiles > 0 ? 'manage' : 'execute'}`}>
                      {storageInfo.gitChangedFiles > 0 ? `${storageInfo.gitChangedFiles} modified` : 'Clean'}
                    </span>
                  )}
                </div>
                <p className="settings-card-sub">
                  Store each request, sequence, and environment as a clean YAML file inside your Git repository (Bruno-style) for PR diffs, branch switching, and CI/CD runs.
                </p>
              </div>
              <div className="button-row">
                {storageInfo?.mode === 'folder' && (
                  <>
                    {onOpenGitSync && (
                      <button
                        type="button"
                        className="button button-small"
                        disabled={gitBusy}
                        onClick={onOpenGitSync}
                      >
                        Git Sync (Pull / Push)
                      </button>
                    )}
                    <button
                      type="button"
                      className="button button-small button-secondary"
                      disabled={gitBusy}
                      onClick={() => {
                        void window.perseid?.openGitTerminal?.().then((res) => {
                          if (res && !res.ok && res.error) setGitError(res.error)
                        })
                      }}
                    >
                      Open Terminal
                    </button>
                    <button
                      type="button"
                      className="button button-small button-secondary"
                      disabled={gitBusy}
                      onClick={() => { void handleReloadFolder() }}
                    >
                      Reload from disk
                    </button>
                    <button
                      type="button"
                      className="button button-small button-secondary"
                      disabled={gitBusy}
                      onClick={() => { void handleSwitchToLocal() }}
                    >
                      Use local storage
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="button button-small button-primary"
                  disabled={gitBusy}
                  onClick={() => { void handlePickGitFolder() }}
                >
                  {storageInfo?.mode === 'folder' ? 'Switch folder…' : 'Open / Link Git folder…'}
                </button>
              </div>
            </div>

            {gitError && <div className="mcp-banner error">{gitError}</div>}

            {storageInfo && (
              <div className="mcp-paths">
                <div className="mcp-path-row">
                  <span className="mcp-path-label">Active path</span>
                  <code className="mcp-path-value" title={storageInfo.path}>{storageInfo.path}</code>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    onClick={() => { void copyText('git-path', storageInfo.path) }}
                  >
                    {copiedKey === 'git-path' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            )}

            {pendingFolder?.folderPath && (
              <div className="git-init-banner">
                <div>
                  <strong>Initialize Git-native workspace in this folder?</strong>
                  <p>
                    <code>{pendingFolder.folderPath}</code> does not contain a <code>perseid.yaml</code> manifest yet
                    {pendingFolder.gitBranch ? ` (Git branch: ${pendingFolder.gitBranch})` : ''}.
                  </p>
                </div>
                <div className="button-row">
                  <button
                    type="button"
                    className="button button-small"
                    disabled={gitBusy}
                    onClick={() => { void handleConfirmInitFolder(true) }}
                  >
                    Export current workspace &amp; link
                  </button>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    disabled={gitBusy}
                    onClick={() => { void handleConfirmInitFolder(false) }}
                  >
                    Initialize empty folder
                  </button>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    disabled={gitBusy}
                    onClick={() => setPendingFolder(null)}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </section>

          {storageInfo && storageInfo.recentFolders.length > 0 && (
            <section className="settings-card">
              <h3>Recent Git folders</h3>
              <div className="git-recent-list">
                {storageInfo.recentFolders.map((folder) => {
                  const isCurrent = storageInfo.mode === 'folder' && storageInfo.folderPath?.toLowerCase() === folder.toLowerCase()
                  return (
                    <div className="git-recent-row" key={folder}>
                      <code title={folder}>{folder}</code>
                      {isCurrent ? (
                        <span className="active-badge">Active</span>
                      ) : (
                        <button
                          type="button"
                          className="button button-small button-secondary"
                          disabled={gitBusy}
                          onClick={() => { void handleOpenRecentFolder(folder) }}
                        >
                          Open
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          <section className="settings-card">
            <h3>How Git-native sync &amp; secrets work</h3>
            <pre className="mcp-config-pre">
              <code>{`my-api-repo/perseid/
  perseid.yaml              # Workspace settings & ordering
  .gitignore                # Ignores local secret/env files
  collections/<name>/
    collection.yaml         # Collection metadata, auth & headers
    <request>.yaml          # 1 clean YAML file per request
  environments/
    staging.yaml            # Non-secret variables + secret key stubs only
  sequences/
    kyc-flow.yaml           # 1 YAML file per sequence (incl. poll, runIf, prompts)`}</code>
            </pre>
            <small className="mcp-secret-note">
              Secret values, request history, and run reports are <strong>never</strong> written to the Git folder — they stay OS-encrypted locally in your user profile vault. You can also run sequences directly from this folder in CI/CD via{' '}
              <code>perseid run -w &lt;folder&gt; --sequence &quot;Name&quot; --html report.html --junit junit.xml</code>.
            </small>
          </section>
        </>
      )}

      {activeTab === 'network' && (
        <>
          <section className="settings-card">
            <h3>Network, TLS, and proxy</h3>
            <div className="settings-toggles">
              <label className="settings-toggle-row">
                <input
                  type="checkbox"
                  checked={cookieJarEnabled}
                  onChange={(event) => {
                    const checked = event.target.checked
                    onChange((draft) => { draft.enableCookieJar = checked })
                  }}
                />
                <div>
                  <strong>Automatic session cookie jar</strong>
                  <small>Stores Set-Cookie headers in memory and sends matching cookies on follow-up requests.</small>
                </div>
              </label>

              <label className="settings-toggle-row">
                <input
                  type="checkbox"
                  checked={Boolean(settings.allowInsecureTls)}
                  onChange={(event) => {
                    const checked = event.target.checked
                    onChange((draft) => { draft.allowInsecureTls = checked })
                  }}
                />
                <div>
                  <strong>Allow self-signed HTTPS certificates (dev only)</strong>
                  <small>Skips TLS certificate verification for local/staging HTTPS endpoints. Keep off for production.</small>
                </div>
              </label>
            </div>

            <div className="settings-proxy-field">
              <label className="field">
                <span>HTTP proxy URL (optional)</span>
                <input
                  placeholder="http://127.0.0.1:8888"
                  value={settings.proxyUrl ?? ''}
                  onChange={(event) => {
                    const value = event.target.value
                    onChange((draft) => { draft.proxyUrl = value })
                  }}
                />
                <small>Leave blank to send requests directly without a proxy.</small>
              </label>
            </div>
          </section>

          <section className="settings-card">
            <div className="settings-card-head">
              <div>
                <h3>Session cookie jar ({cookies.length})</h3>
                <p className="settings-card-sub">Cookies captured during this session are kept in memory only.</p>
              </div>
              <div className="button-row">
                <button type="button" className="button button-small button-secondary" onClick={() => { void refreshCookies() }}>
                  Refresh
                </button>
                <button
                  type="button"
                  className="button button-small button-danger"
                  disabled={cookies.length === 0}
                  onClick={() => { void clearAllCookies() }}
                >
                  Clear cookies
                </button>
              </div>
            </div>
            {cookieStatus && <small className="script-api-note">{cookieStatus}</small>}
            {cookies.length === 0 ? (
              <div className="empty-rows">No cookies captured yet. Send a request that returns Set-Cookie headers.</div>
            ) : (
              <div className="cookie-table">
                {cookies.map((cookie) => (
                  <div className="cookie-row" key={`${cookie.domain}|${cookie.path}|${cookie.name}`}>
                    <code>{cookie.name}</code>
                    <span className="cookie-domain">{cookie.domain}{cookie.path}</span>
                    <span className="cookie-val" title={cookie.value}>{cookie.httpOnly ? 'HttpOnly' : cookie.value}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {activeTab === 'mcp' && (
        <>
          <section className="settings-card">
            <div className="settings-card-head">
              <div>
                <div className="mcp-title-row">
                  <h3>MCP stdio server</h3>
                  {mcpInfo && (
                    <span className={`mcp-status-pill ${mcpInfo.cliScriptExists ? 'ready' : 'warn'}`}>
                      {mcpInfo.cliScriptExists ? 'Ready' : 'Build required'}
                    </span>
                  )}
                </div>
                <p className="settings-card-sub">
                  Connect AI assistants (Claude Desktop, Cursor, VS Code, Antigravity) to this Perseid workspace over stdio JSON-RPC.
                </p>
              </div>
              <div className="button-row">
                <button
                  type="button"
                  className="button button-small button-secondary"
                  disabled={mcpLoading}
                  onClick={() => { void refreshMcpInfo() }}
                >
                  {mcpLoading ? 'Refreshing…' : 'Refresh'}
                </button>
                <button
                  type="button"
                  className="button button-small button-primary"
                  disabled={mcpTesting || !mcpInfo}
                  onClick={() => { void runMcpTest() }}
                >
                  {mcpTesting ? 'Testing…' : 'Test MCP Server'}
                </button>
              </div>
            </div>

            {mcpError && <div className="mcp-banner error">{mcpError}</div>}

            {mcpInfo && !mcpInfo.cliScriptExists && (
              <div className="mcp-banner warn">
                MCP binary was not found at <code>{mcpInfo.cliScriptPath}</code>. Run <code>npm run build:cli</code> to build it.
              </div>
            )}

            {mcpTestResult && (
              <div className={`mcp-banner ${mcpTestResult.ok ? 'ok' : 'error'}`}>
                {mcpTestResult.ok ? (
                  <>
                    <strong>Handshake passed</strong> in {mcpTestResult.durationMs} ms · protocol{' '}
                    <code>{mcpTestResult.protocolVersion}</code> · {mcpTestResult.toolCount} tools ·{' '}
                    {mcpTestResult.resourceCount} resources
                  </>
                ) : (
                  <>
                    <strong>Health check failed:</strong> {mcpTestResult.error}
                  </>
                )}
              </div>
            )}

            {mcpInfo && (
              <div className="mcp-paths">
                <div className="mcp-path-row">
                  <span className="mcp-path-label">MCP binary</span>
                  <code className="mcp-path-value" title={mcpInfo.cliScriptPath}>{mcpInfo.cliScriptPath}</code>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    onClick={() => { void copyText('cli', mcpInfo.cliScriptPath) }}
                  >
                    {copiedKey === 'cli' ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div className="mcp-path-row">
                  <span className="mcp-path-label">Workspace</span>
                  <code className="mcp-path-value" title={mcpInfo.workspacePath}>{mcpInfo.workspacePath}</code>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    onClick={() => { void copyText('workspace', mcpInfo.workspacePath) }}
                  >
                    {copiedKey === 'workspace' ? 'Copied' : 'Copy'}
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="settings-card">
            <div className="settings-card-head">
              <div>
                <h3>Client configuration</h3>
                <p className="settings-card-sub">{selectedFormatMeta.hint}</p>
              </div>
              <button
                type="button"
                className="button button-small button-primary"
                disabled={!generatedConfig}
                onClick={() => { void copyText('config', generatedConfig) }}
              >
                {copiedKey === 'config' ? 'Copied!' : 'Copy config'}
              </button>
            </div>

            <div className="mcp-format-tabs" role="tablist" aria-label="MCP client format">
              {CLIENT_FORMAT_OPTIONS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="tab"
                  aria-selected={clientFormat === option.id}
                  className={`mcp-format-tab ${clientFormat === option.id ? 'active' : ''}`}
                  onClick={() => setClientFormat(option.id)}
                >
                  {option.label}
                </button>
              ))}
            </div>

            <div className="mcp-options-grid">
              <label className="field">
                <span>Default environment (--env)</span>
                <select value={mcpEnvId} onChange={(event) => setMcpEnvId(event.target.value)}>
                  <option value="">Use active workspace environment</option>
                  {environments.map((env) => (
                    <option key={env.id} value={env.id}>
                      {env.name}
                      {env.id === settings.activeEnvironmentId ? ' (active)' : ''}
                    </option>
                  ))}
                </select>
              </label>

              <div className="mcp-checkbox-stack">
                <label className="mcp-inline-check">
                  <input
                    type="checkbox"
                    checked={includeWorkspaceArg}
                    onChange={(event) => setIncludeWorkspaceArg(event.target.checked)}
                  />
                  <span>Pin <code>--workspace</code> path</span>
                </label>
                <label className="mcp-inline-check">
                  <input
                    type="checkbox"
                    checked={includeSecretPlaceholders}
                    disabled={detectedSecretKeys.length === 0}
                    onChange={(event) => setIncludeSecretPlaceholders(event.target.checked)}
                  />
                  <span>
                    Include <code>PERSEID_VAR_*</code> secret placeholders ({detectedSecretKeys.length})
                  </span>
                </label>
                <label className="mcp-inline-check">
                  <input
                    type="checkbox"
                    checked={includeProxyArg}
                    disabled={!settings.proxyUrl?.trim()}
                    onChange={(event) => setIncludeProxyArg(event.target.checked)}
                  />
                  <span>Include proxy URL (<code>--proxy</code>)</span>
                </label>
                <label className="mcp-inline-check">
                  <input
                    type="checkbox"
                    checked={includeInsecureArg}
                    onChange={(event) => setIncludeInsecureArg(event.target.checked)}
                  />
                  <span>Allow self-signed TLS (<code>--insecure</code>)</span>
                </label>
              </div>
            </div>

            <pre className="mcp-config-pre">
              <code>{generatedConfig || 'Loading MCP configuration…'}</code>
            </pre>

            <small className="mcp-secret-note">
              OS-encrypted secret values are never exported to MCP configs. Supply runtime secrets via{' '}
              <code>PERSEID_VAR_&lt;KEY&gt;</code> environment variables or per-call tool overrides; values are redacted from all outputs.
            </small>
          </section>

          {mcpInfo && (
            <section className="settings-card">
              <div className="settings-card-head">
                <div>
                  <h3>Available tools &amp; resources</h3>
                  <p className="settings-card-sub">
                    {mcpInfo.tools.length} tools and {mcpInfo.resources.length} read-only resources · MCP {mcpInfo.protocolVersion}
                  </p>
                </div>
                <input
                  className="mcp-catalog-search"
                  type="search"
                  placeholder="Filter tools or resources…"
                  value={catalogQuery}
                  onChange={(event) => setCatalogQuery(event.target.value)}
                />
              </div>

              <div className="mcp-format-tabs">
                {(
                  [
                    { id: 'all', label: `All tools (${mcpInfo.tools.length})` },
                    { id: 'inspect', label: `Inspect (${mcpInfo.tools.filter((t) => t.category === 'inspect').length})` },
                    { id: 'execute', label: `Execute (${mcpInfo.tools.filter((t) => t.category === 'execute').length})` },
                    { id: 'manage', label: `Manage (${mcpInfo.tools.filter((t) => t.category === 'manage').length})` },
                    { id: 'resources', label: `Resources (${mcpInfo.resources.length})` }
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`mcp-format-tab ${catalogFilter === item.id ? 'active' : ''}`}
                    onClick={() => setCatalogFilter(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {catalogFilter === 'resources' ? (
                filteredResources.length === 0 ? (
                  <div className="empty-rows">No resources match "{catalogQuery}".</div>
                ) : (
                  <div className="mcp-catalog-list">
                    {filteredResources.map((resource) => (
                      <div className="mcp-catalog-item" key={resource.uri}>
                        <div className="mcp-catalog-head">
                          <code>{resource.uri}</code>
                          <span className="mcp-badge inspect">resource</span>
                        </div>
                        <p>{resource.description}</p>
                      </div>
                    ))}
                  </div>
                )
              ) : filteredTools.length === 0 ? (
                <div className="empty-rows">No tools match "{catalogQuery}".</div>
              ) : (
                <div className="mcp-catalog-list">
                  {filteredTools.map((tool) => (
                    <div className="mcp-catalog-item" key={tool.name}>
                      <div className="mcp-catalog-head">
                        <code>{tool.name}</code>
                        <div className="mcp-badge-group">
                          <span className={`mcp-badge ${tool.category}`}>{tool.category}</span>
                          {tool.destructive && <span className="mcp-badge destructive">destructive</span>}
                        </div>
                      </div>
                      <p>{tool.description}</p>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </div>
  )
}
