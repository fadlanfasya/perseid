import { useEffect, useMemo, useRef, useState } from 'react'
import type { GitActionResult, GitSyncStatus, WorkspaceReloadResult } from '../../shared/ipc'

interface GitSyncPopoverProps {
  open: boolean
  anchorRef: React.RefObject<HTMLElement | null>
  hasUnsavedChanges: boolean
  savingWorkspace: boolean
  initialStatus: GitSyncStatus | null
  onClose: () => void
  onSaveWorkspace: () => Promise<unknown>
  onApplyReload: (reloaded: WorkspaceReloadResult) => void
  onStatusSync: (status: GitSyncStatus) => void
  onOpenGitSettings: () => void
  onNotify: (message: string) => void
}

function statusBadgeClass(code: string): string {
  switch (code) {
    case 'A':
    case '?':
      return 'is-added'
    case 'D':
      return 'is-deleted'
    case 'U':
      return 'is-conflict'
    case 'R':
      return 'is-renamed'
    default:
      return 'is-modified'
  }
}

export function GitSyncPopover({
  open,
  anchorRef,
  hasUnsavedChanges,
  savingWorkspace,
  initialStatus,
  onClose,
  onSaveWorkspace,
  onApplyReload,
  onStatusSync,
  onOpenGitSettings,
  onNotify
}: GitSyncPopoverProps) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [status, setStatus] = useState<GitSyncStatus | null>(initialStatus)
  const [busyAction, setBusyAction] = useState<'status' | 'fetch' | 'pull' | 'commit' | 'push' | null>(null)
  const [commitMessage, setCommitMessage] = useState('')
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set())
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string; output?: string } | null>(null)

  useEffect(() => {
    if (initialStatus) {
      setStatus(initialStatus)
    }
  }, [initialStatus])

  async function refreshStatus(doFetch: boolean): Promise<void> {
    if (!window.perseid?.getGitSyncStatus) return
    setBusyAction(doFetch ? 'fetch' : 'status')
    if (doFetch) setFeedback(null)
    try {
      const next = await window.perseid.getGitSyncStatus({ fetch: doFetch })
      setStatus(next)
      onStatusSync(next)
      if (next.error) {
        setFeedback({ kind: 'error', text: next.error })
      } else if (doFetch) {
        setFeedback({
          kind: 'ok',
          text:
            next.behind > 0
              ? `Fetched remote · ${next.behind} commit${next.behind === 1 ? '' : 's'} behind.`
              : 'Fetched remote · up to date.'
        })
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Failed to inspect Git status.' })
    } finally {
      setBusyAction(null)
    }
  }

  useEffect(() => {
    if (!open) return
    setFeedback(null)
    void refreshStatus(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // Keep selectedPaths synced to all current changes when the file list changes
  const changePathsKey = useMemo(
    () => (status?.changes ?? []).map((c) => c.path).join('\n'),
    [status?.changes]
  )
  useEffect(() => {
    const paths = (status?.changes ?? []).map((c) => c.path)
    setSelectedPaths(new Set(paths))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changePathsKey])

  // Close on Escape or click outside
  useEffect(() => {
    if (!open) return
    function handlePointerDown(event: MouseEvent) {
      const target = event.target as Node | null
      if (!target) return
      if (panelRef.current?.contains(target)) return
      if (anchorRef.current?.contains(target)) return
      onClose()
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, anchorRef, onClose])

  if (!open) return null

  const changes = status?.changes ?? []
  const allSelected = changes.length > 0 && selectedPaths.size === changes.length
  const selectedCount = selectedPaths.size
  const isBusy = busyAction !== null || savingWorkspace

  function togglePath(path: string): void {
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function toggleAllPaths(): void {
    if (allSelected) {
      setSelectedPaths(new Set())
    } else {
      setSelectedPaths(new Set(changes.map((c) => c.path)))
    }
  }

  function applyActionResult(res: GitActionResult, clearMessageOnOk: boolean): void {
    setStatus(res.status)
    onStatusSync(res.status)
    if (res.reloaded) {
      onApplyReload(res.reloaded)
    }
    if (res.ok) {
      const msg = res.summary || 'Git action completed.'
      setFeedback({ kind: 'ok', text: msg, output: res.output })
      onNotify(msg)
      if (clearMessageOnOk) setCommitMessage('')
    } else {
      setFeedback({ kind: 'error', text: res.error || 'Git action failed.', output: res.output })
    }
  }

  async function handleSaveFirst(): Promise<void> {
    await onSaveWorkspace()
    await refreshStatus(false)
  }

  async function handlePull(): Promise<void> {
    if (!window.perseid?.gitPull || isBusy) return
    setBusyAction('pull')
    setFeedback(null)
    try {
      const res = await window.perseid.gitPull()
      applyActionResult(res, false)
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Git pull failed.' })
    } finally {
      setBusyAction(null)
    }
  }

  async function handlePush(): Promise<void> {
    if (!window.perseid?.gitPush || isBusy) return
    setBusyAction('push')
    setFeedback(null)
    try {
      const res = await window.perseid.gitPush()
      applyActionResult(res, false)
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Git push failed.' })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleCommit(push: boolean): Promise<void> {
    if (!window.perseid?.gitCommit || isBusy) return
    const trimmed = commitMessage.trim()
    if (!trimmed) {
      setFeedback({ kind: 'error', text: 'Enter a commit message first.' })
      return
    }
    if (selectedCount === 0) {
      setFeedback({ kind: 'error', text: 'Select at least one changed file to commit.' })
      return
    }
    setBusyAction('commit')
    setFeedback(null)
    try {
      const paths = allSelected ? undefined : Array.from(selectedPaths)
      const res = await window.perseid.gitCommit({
        message: trimmed,
        push,
        ...(paths ? { paths } : {})
      })
      applyActionResult(res, true)
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : 'Git commit failed.' })
    } finally {
      setBusyAction(null)
    }
  }

  async function handleOpenTerminal(): Promise<void> {
    if (!window.perseid?.openGitTerminal) return
    const res = await window.perseid.openGitTerminal()
    if (!res.ok) {
      setFeedback({ kind: 'error', text: res.error || 'Could not open system terminal.' })
    }
  }

  return (
    <div
      ref={panelRef}
      className="git-sync-popover"
      role="dialog"
      aria-label="Git Sync"
    >
      <div className="git-sync-head">
        <div className="git-sync-branch-meta">
          <div className="git-sync-branch-row">
            <span className="git-sync-branch-name" title={status?.branch || 'folder'}>
              {status?.branch || 'folder'}
            </span>
            {status?.upstream && (
              <span className="git-sync-upstream" title={`Tracking ${status.upstream}`}>
                → {status.upstream}
              </span>
            )}
          </div>
          {status?.isGitRepo && (
            <div className="git-sync-counters">
              {status.behind > 0 && (
                <span className="git-sync-chip is-behind" title={`${status.behind} commit(s) to pull`}>
                  ↓ {status.behind}
                </span>
              )}
              {status.ahead > 0 && (
                <span className="git-sync-chip is-ahead" title={`${status.ahead} commit(s) to push`}>
                  ↑ {status.ahead}
                </span>
              )}
              {status.hasConflicts && (
                <span className="git-sync-chip is-conflict">Conflicts</span>
              )}
              {!status.upstream && status.hasRemote && (
                <span className="git-sync-chip">No upstream</span>
              )}
              {!status.hasRemote && (
                <span className="git-sync-chip">Local repo</span>
              )}
            </div>
          )}
        </div>
        <div className="git-sync-head-actions">
          {status?.isGitRepo && (
            <button
              type="button"
              className="button button-small button-secondary"
              disabled={isBusy}
              title="Fetch remote status"
              onClick={() => { void refreshStatus(true) }}
            >
              {busyAction === 'fetch' ? 'Fetching…' : 'Fetch'}
            </button>
          )}
          <button
            type="button"
            className="git-sync-icon-btn"
            title="Git workspace settings"
            onClick={() => {
              onClose()
              onOpenGitSettings()
            }}
          >
            ⚙
          </button>
        </div>
      </div>

      {hasUnsavedChanges && (
        <div className="git-sync-unsaved">
          <span>Unsaved workspace edits won&apos;t appear in Git until saved.</span>
          <button
            type="button"
            className="button button-small"
            disabled={isBusy}
            onClick={() => { void handleSaveFirst() }}
          >
            {savingWorkspace ? 'Saving…' : 'Save now'}
          </button>
        </div>
      )}

      {!status?.gitAvailable ? (
        <div className="git-sync-empty">
          <p>Git CLI was not found on your system PATH. Install Git to use quick Pull, Commit, and Push.</p>
        </div>
      ) : !status.isGitRepo ? (
        <div className="git-sync-empty">
          <p>This Perseid YAML folder is not inside a Git repository yet. Run <code>git init</code> in Terminal to enable Git Sync.</p>
          <div className="git-sync-quick-bar">
            <button
              type="button"
              className="button button-small button-secondary"
              onClick={() => { void handleOpenTerminal() }}
            >
              Open Terminal
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="git-sync-quick-bar">
            <button
              type="button"
              className={`button button-small ${status.behind > 0 ? '' : 'button-secondary'}`}
              disabled={isBusy || !status.upstream || status.hasConflicts}
              title={!status.upstream ? 'No upstream branch configured yet' : 'Pull fast-forward changes and reload workspace'}
              onClick={() => { void handlePull() }}
            >
              {busyAction === 'pull'
                ? 'Pulling…'
                : status.behind > 0
                  ? `Pull ↓${status.behind}`
                  : 'Pull'}
            </button>
            <button
              type="button"
              className={`button button-small ${status.ahead > 0 ? '' : 'button-secondary'}`}
              disabled={isBusy || !status.hasRemote || status.hasConflicts}
              title={!status.hasRemote ? 'Configure a Git remote in Terminal first' : 'Push committed changes to remote'}
              onClick={() => { void handlePush() }}
            >
              {busyAction === 'push'
                ? 'Pushing…'
                : status.ahead > 0
                  ? `Push ↑${status.ahead}`
                  : 'Push'}
            </button>
            <button
              type="button"
              className="button button-small button-secondary"
              disabled={isBusy}
              title="Open system terminal in this Perseid folder for branches, PRs, or conflict resolution"
              onClick={() => { void handleOpenTerminal() }}
            >
              Terminal
            </button>
          </div>

          <div className="git-sync-section">
            <div className="git-sync-section-head">
              <span>
                Changes in folder {changes.length > 0 ? `(${selectedCount}/${changes.length})` : ''}
              </span>
              {changes.length > 1 && (
                <button
                  type="button"
                  className="git-sync-link-btn"
                  onClick={toggleAllPaths}
                >
                  {allSelected ? 'Select none' : 'Select all'}
                </button>
              )}
            </div>

            {changes.length === 0 ? (
              <div className="git-sync-clean">
                <span>Working tree clean in this Perseid folder.</span>
                {status.lastCommitHash && (
                  <small title={status.lastCommitSubject}>
                    <code>{status.lastCommitHash}</code> {status.lastCommitSubject}
                  </small>
                )}
              </div>
            ) : (
              <ul className="git-sync-file-list">
                {changes.map((file) => {
                  const checked = selectedPaths.has(file.path)
                  return (
                    <li key={file.path} className="git-sync-file-item">
                      <label>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={isBusy || file.status === 'U'}
                          onChange={() => togglePath(file.path)}
                        />
                        <span className={`git-sync-status-code ${statusBadgeClass(file.status)}`} title={file.label}>
                          {file.status}
                        </span>
                        <span className="git-sync-file-path" title={file.path}>
                          {file.path}
                        </span>
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}

            {status.otherRepoChangesCount > 0 && (
              <p className="git-sync-monorepo-note">
                {status.otherRepoChangesCount} other change{status.otherRepoChangesCount === 1 ? '' : 's'} outside this Perseid folder won&apos;t be committed.
              </p>
            )}
          </div>

          {changes.length > 0 && (
            <div className="git-sync-commit-box">
              <input
                type="text"
                value={commitMessage}
                placeholder="Commit message… (Ctrl+Enter to commit)"
                disabled={isBusy || status.hasConflicts}
                onChange={(event) => setCommitMessage(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault()
                    void handleCommit(status.hasRemote)
                  }
                }}
              />
              <div className="git-sync-commit-actions">
                <button
                  type="button"
                  className="button button-small button-secondary"
                  disabled={isBusy || !commitMessage.trim() || selectedCount === 0 || status.hasConflicts}
                  onClick={() => { void handleCommit(false) }}
                >
                  {busyAction === 'commit' ? 'Committing…' : 'Commit'}
                </button>
                {status.hasRemote && (
                  <button
                    type="button"
                    className="button button-small"
                    disabled={isBusy || !commitMessage.trim() || selectedCount === 0 || status.hasConflicts}
                    onClick={() => { void handleCommit(true) }}
                  >
                    {busyAction === 'commit' ? 'Syncing…' : 'Commit & Push'}
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      )}

      {feedback && (
        <div className={`git-sync-feedback ${feedback.kind === 'error' ? 'is-error' : 'is-ok'}`}>
          <div className="git-sync-feedback-row">
            <span>{feedback.text}</span>
            {feedback.kind === 'error' && status?.isGitRepo && (
              <button
                type="button"
                className="git-sync-link-btn"
                onClick={() => { void handleOpenTerminal() }}
              >
                Open Terminal
              </button>
            )}
          </div>
          {feedback.output && (
            <details className="git-sync-output">
              <summary>Git output</summary>
              <pre>{feedback.output}</pre>
            </details>
          )}
        </div>
      )}
    </div>
  )
}
