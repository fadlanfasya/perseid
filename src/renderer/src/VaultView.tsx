import { useCallback, useEffect, useState, type FormEvent } from 'react'
import type { Environment } from '../../shared/domain'
import type { VaultSecretItem, VaultStatus } from '../../shared/ipc'
import { createEnvironmentVariable } from './workspace-utils'

interface VaultViewProps {
  environments: Environment[]
  vaultStatus: VaultStatus
  onVaultStatusChange: (status: VaultStatus) => void
  onCommitVaultChange: (
    mutator: (environments: Environment[]) => void,
    secretPatch: Record<string, string | null>
  ) => Promise<boolean>
  onNotify: (message: string) => void
}

export function VaultView({
  environments,
  vaultStatus,
  onVaultStatusChange,
  onCommitVaultChange,
  onNotify
}: VaultViewProps) {
  const [items, setItems] = useState<VaultSecretItem[]>([])
  const [loading, setLoading] = useState(false)
  const [filterEnvId, setFilterEnvId] = useState<string>('all')
  const [search, setSearch] = useState('')
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)

  // Unlock form
  const [unlockPass, setUnlockPass] = useState('')
  const [unlockError, setUnlockError] = useState<string | null>(null)

  // Passphrase setup / change form
  const [showPassSetup, setShowPassSetup] = useState(false)
  const [currentPass, setCurrentPass] = useState('')
  const [newPass, setNewPass] = useState('')
  const [confirmPass, setConfirmPass] = useState('')
  const [passError, setPassError] = useState<string | null>(null)

  // Add new secret form
  const [showAddForm, setShowAddForm] = useState(false)
  const [addEnvId, setAddEnvId] = useState<string>(() => environments[0]?.id ?? '')
  const [addKey, setAddKey] = useState('')
  const [addValue, setAddValue] = useState('')

  useEffect(() => {
    if (!addEnvId && environments[0]?.id) {
      setAddEnvId(environments[0].id)
    }
  }, [addEnvId, environments])

  const loadSecrets = useCallback(async () => {
    setLoading(true)
    try {
      const res = await window.perseid.getVaultSecrets()
      setItems(res.items)
      if (!res.unlocked) {
        setRevealedIds({})
        setEditingId(null)
      }
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadSecrets()
  }, [vaultStatus.unlocked, vaultStatus.secretCount, loadSecrets])

  async function handleUnlock(e?: FormEvent) {
    e?.preventDefault()
    setUnlockError(null)
    const res = await window.perseid.unlockVault({ passphrase: unlockPass })
    onVaultStatusChange(res.status)
    if (!res.ok) {
      setUnlockError(res.error ?? 'Unable to unlock vault.')
      return
    }
    setUnlockPass('')
    await loadSecrets()
  }

  async function handleLock() {
    const status = await window.perseid.lockVault()
    onVaultStatusChange(status)
    setRevealedIds({})
    setEditingId(null)
    setItems((prev) => prev.map((item) => ({ ...item, value: undefined })))
    onNotify('Secret vault locked.')
  }

  async function handleSavePassphrase(e: FormEvent) {
    e.preventDefault()
    setPassError(null)
    if (newPass !== confirmPass) {
      setPassError('New PIN / passphrase confirmation does not match.')
      return
    }
    const res = await window.perseid.setupVaultPassphrase({
      currentPassphrase: currentPass,
      newPassphrase: newPass
    })
    onVaultStatusChange(res.status)
    if (!res.ok) {
      setPassError(res.error ?? 'Failed to update vault passphrase.')
      return
    }
    setCurrentPass('')
    setNewPass('')
    setConfirmPass('')
    setShowPassSetup(false)
    onNotify('Vault PIN / passphrase updated.')
  }

  async function handleRemovePassphrase() {
    setPassError(null)
    const res = await window.perseid.setupVaultPassphrase({
      currentPassphrase: currentPass,
      newPassphrase: null
    })
    onVaultStatusChange(res.status)
    if (!res.ok) {
      setPassError(res.error ?? 'Enter current passphrase to remove lock PIN.')
      return
    }
    setCurrentPass('')
    setNewPass('')
    setConfirmPass('')
    setShowPassSetup(false)
    onNotify('Vault passphrase removed (quick-lock mode active).')
  }

  async function handleAddSecret(e: FormEvent) {
    e.preventDefault()
    const targetEnvId = addEnvId || environments[0]?.id
    const key = addKey.trim()
    if (!targetEnvId || !key) return
    const nextVar = createEnvironmentVariable()
    nextVar.key = key
    nextVar.secret = true
    nextVar.enabled = true
    nextVar.value = addValue
    nextVar.hasValue = Boolean(addValue)

    const ok = await onCommitVaultChange(
      (draft) => {
        draft.find((env) => env.id === targetEnvId)?.variables.push(nextVar)
      },
      { [nextVar.id]: addValue }
    )
    if (!ok) return
    setAddKey('')
    setAddValue('')
    setShowAddForm(false)
    await loadSecrets()
    onNotify(`Secret "${key}" saved to vault.`)
  }

  async function handleCommitEdit(item: VaultSecretItem) {
    const ok = await onCommitVaultChange(
      (draft) => {
        const target = draft
          .find((env) => env.id === item.environmentId)
          ?.variables.find((v) => v.id === item.variableId)
        if (target) {
          target.value = editDraft
          target.hasValue = Boolean(editDraft)
        }
      },
      { [item.variableId]: editDraft || null }
    )
    if (!ok) return
    setEditingId(null)
    setEditDraft('')
    await loadSecrets()
    onNotify(`Updated secret "${item.key}".`)
  }

  async function handleDeleteSecret(item: VaultSecretItem) {
    const ok = await onCommitVaultChange(
      (draft) => {
        const env = draft.find((entry) => entry.id === item.environmentId)
        const idx = env?.variables.findIndex((v) => v.id === item.variableId) ?? -1
        if (env && idx >= 0) env.variables.splice(idx, 1)
      },
      { [item.variableId]: null }
    )
    if (!ok) return
    await loadSecrets()
    onNotify(`Removed secret "${item.key}".`)
  }

  async function handleCopy(item: VaultSecretItem) {
    if (!item.value) return
    try {
      await navigator.clipboard.writeText(item.value)
      setCopiedId(item.variableId)
      setTimeout(() => setCopiedId((cur) => (cur === item.variableId ? null : cur)), 1500)
    } catch {
      onNotify('Unable to copy secret to clipboard.')
    }
  }

  const filteredItems = items.filter((item) => {
    if (filterEnvId !== 'all' && item.environmentId !== filterEnvId) return false
    const q = search.trim().toLowerCase()
    if (!q) return true
    return item.key.toLowerCase().includes(q) || item.environmentName.toLowerCase().includes(q)
  })

  const allRevealed = filteredItems.length > 0 && filteredItems.every((item) => revealedIds[item.variableId])

  return (
    <div className="workspace-grid">
      <section className="collection-panel">
        <div className="panel-heading">
          <div>
            <h2>Secret Vault</h2>
          </div>
          {vaultStatus.unlocked ? (
            <button type="button" className="button button-small" onClick={() => { void handleLock() }}>
              Lock
            </button>
          ) : (
            <span className="vault-pill vault-pill-locked">Locked</span>
          )}
        </div>

        <div className="vault-sidebar-card">
          <div className="vault-status-row">
            <strong>{vaultStatus.unlocked ? 'Vault Unlocked' : 'Vault Locked'}</strong>
            <small>{vaultStatus.secretCount} secret{vaultStatus.secretCount === 1 ? '' : 's'}</small>
          </div>
          <p className="vault-sidebar-note">
            {vaultStatus.hasPassphrase
              ? 'Protected by OS DPAPI + Vault PIN/Passphrase.'
              : 'Protected by OS DPAPI. Set a PIN to require unlock before viewing secrets.'}
          </p>
          <button
            type="button"
            className="button button-small"
            onClick={() => {
              setPassError(null)
              setShowPassSetup((prev) => !prev)
            }}
          >
            {vaultStatus.hasPassphrase ? 'Change / Remove PIN' : 'Set Vault PIN'}
          </button>

          {showPassSetup && (
            <form className="vault-pass-form" onSubmit={(e) => { void handleSavePassphrase(e) }}>
              {vaultStatus.hasPassphrase && (
                <label className="field">
                  <span>Current PIN</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={currentPass}
                    onChange={(e) => setCurrentPass(e.target.value)}
                    placeholder="Current PIN or passphrase"
                  />
                </label>
              )}
              <label className="field">
                <span>New PIN / Passphrase</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={newPass}
                  onChange={(e) => setNewPass(e.target.value)}
                  placeholder="Min. 4 characters"
                />
              </label>
              <label className="field">
                <span>Confirm</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={confirmPass}
                  onChange={(e) => setConfirmPass(e.target.value)}
                  placeholder="Repeat PIN"
                />
              </label>
              {passError && <p className="vault-error">{passError}</p>}
              <div className="vault-pass-actions">
                <button type="submit" className="button button-small button-primary">Save PIN</button>
                {vaultStatus.hasPassphrase && (
                  <button type="button" className="button button-small button-danger" onClick={() => { void handleRemovePassphrase() }}>
                    Remove PIN
                  </button>
                )}
              </div>
            </form>
          )}
        </div>

        <div className="environment-list">
          <button
            type="button"
            className={`environment-row ${filterEnvId === 'all' ? 'selected' : ''}`}
            onClick={() => setFilterEnvId('all')}
          >
            <span>
              <strong>All environments</strong>
              <small>{items.length} secrets</small>
            </span>
          </button>
          {environments.map((env) => {
            const count = env.variables.filter((v) => v.secret).length
            return (
              <button
                type="button"
                className={`environment-row ${filterEnvId === env.id ? 'selected' : ''}`}
                key={env.id}
                onClick={() => setFilterEnvId(env.id)}
              >
                <span>
                  <strong>{env.name}</strong>
                  <small>{count} secret{count === 1 ? '' : 's'}</small>
                </span>
              </button>
            )
          })}
        </div>
      </section>

      <section className="editor-panel">
        {!vaultStatus.unlocked ? (
          <div className="vault-locked-stage">
            <div className="vault-lock-card">
              <div className="vault-lock-icon" aria-hidden="true">
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <rect x="4" y="11" width="16" height="10" rx="2" />
                  <path d="M8 11V7a4 4 0 0 1 8 0v4" />
                </svg>
              </div>
              <h2>Vault is locked</h2>
              <p>
                {vaultStatus.hasPassphrase
                  ? 'Enter your Vault PIN or passphrase to view, copy, or edit decrypted secrets.'
                  : 'Unlock the vault to inspect, copy, or manage decrypted secret values.'}
              </p>

              <form className="vault-unlock-form" onSubmit={(e) => { void handleUnlock(e) }}>
                {vaultStatus.hasPassphrase && (
                  <input
                    type="password"
                    autoFocus
                    autoComplete="off"
                    value={unlockPass}
                    onChange={(e) => setUnlockPass(e.target.value)}
                    placeholder="Enter Vault PIN or passphrase"
                    aria-label="Vault PIN or passphrase"
                  />
                )}
                {unlockError && <p className="vault-error">{unlockError}</p>}
                <button type="submit" className="button button-primary">
                  Unlock Vault
                </button>
              </form>

              <small className="vault-lock-footnote">
                Requests and sequences continue using encrypted Windows DPAPI secrets even while the vault is locked.
              </small>
            </div>
          </div>
        ) : (
          <div className="editor-content">
            <div className="editor-heading">
              <div>
                <h2>Unlocked Secrets</h2>
              </div>
              <div className="vault-toolbar-actions">
                <button
                  type="button"
                  className="button button-small"
                  onClick={() => {
                    if (allRevealed) {
                      setRevealedIds({})
                    } else {
                      const next: Record<string, boolean> = {}
                      filteredItems.forEach((item) => { next[item.variableId] = true })
                      setRevealedIds(next)
                    }
                  }}
                >
                  {allRevealed ? 'Hide all' : 'Show all'}
                </button>
                <button
                  type="button"
                  className="button button-small button-primary"
                  disabled={environments.length === 0}
                  onClick={() => setShowAddForm((prev) => !prev)}
                >
                  + Add secret
                </button>
                <button type="button" className="button button-small" onClick={() => { void handleLock() }}>
                  Lock Vault
                </button>
              </div>
            </div>

            {showAddForm && (
              <form className="vault-add-bar" onSubmit={(e) => { void handleAddSecret(e) }}>
                <select
                  aria-label="Target environment"
                  value={addEnvId}
                  onChange={(e) => setAddEnvId(e.target.value)}
                >
                  {environments.map((env) => (
                    <option key={env.id} value={env.id}>{env.name}</option>
                  ))}
                </select>
                <input
                  placeholder="Key (e.g. apiToken)"
                  value={addKey}
                  onChange={(e) => setAddKey(e.target.value)}
                  required
                />
                <input
                  placeholder="Secret value"
                  value={addValue}
                  onChange={(e) => setAddValue(e.target.value)}
                />
                <button type="submit" className="button button-small button-primary">Save</button>
                <button type="button" className="button button-small" onClick={() => setShowAddForm(false)}>Cancel</button>
              </form>
            )}

            <div className="vault-search-bar">
              <input
                type="search"
                placeholder="Filter secrets by key or environment…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>

            {loading ? (
              <div className="empty-state compact"><p>Loading decrypted secrets…</p></div>
            ) : filteredItems.length === 0 ? (
              <div className="empty-state compact">
                <strong>No secret variables found</strong>
                <p>Click &ldquo;+ Add secret&rdquo; above or mark any variable as Secret in Environments.</p>
              </div>
            ) : (
              <div className="vault-list">
                {filteredItems.map((item) => {
                  const isRevealed = Boolean(revealedIds[item.variableId])
                  const isEditing = editingId === item.variableId
                  return (
                    <div className="vault-item" key={item.variableId}>
                      <div className="vault-item-head">
                        <div className="vault-item-title">
                          <code>{`{{${item.key || 'unnamed'}}}`}</code>
                          <span className="vault-env-tag">{item.environmentName}</span>
                          {!item.enabled && <span className="vault-disabled-tag">Disabled</span>}
                        </div>
                        <div className="vault-item-actions">
                          {!isEditing && (
                            <>
                              <button
                                type="button"
                                className="button button-small"
                                onClick={() =>
                                  setRevealedIds((prev) => ({ ...prev, [item.variableId]: !prev[item.variableId] }))
                                }
                              >
                                {isRevealed ? 'Hide' : 'Show'}
                              </button>
                              <button
                                type="button"
                                className="button button-small"
                                disabled={!item.value}
                                onClick={() => { void handleCopy(item) }}
                              >
                                {copiedId === item.variableId ? 'Copied' : 'Copy'}
                              </button>
                              <button
                                type="button"
                                className="button button-small"
                                onClick={() => {
                                  setEditingId(item.variableId)
                                  setEditDraft(item.value ?? '')
                                }}
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                className="icon-button"
                                aria-label={`Delete secret ${item.key}`}
                                onClick={() => { void handleDeleteSecret(item) }}
                              >
                                ×
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {isEditing ? (
                        <div className="vault-edit-row">
                          <input
                            type="text"
                            autoFocus
                            value={editDraft}
                            onChange={(e) => setEditDraft(e.target.value)}
                            placeholder="Enter new secret value"
                          />
                          <button type="button" className="button button-small button-primary" onClick={() => { void handleCommitEdit(item) }}>
                            Save
                          </button>
                          <button type="button" className="button button-small" onClick={() => setEditingId(null)}>
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="vault-item-value">
                          {!item.hasValue && !item.value ? (
                            <span className="vault-empty-val">Empty secret</span>
                          ) : item.hasValue && !item.value ? (
                            <span className="vault-empty-val">Encrypted in a previous Electron build — click Edit to re-save in Wails Vault</span>
                          ) : isRevealed ? (
                            <code className="vault-plaintext">{item.value}</code>
                          ) : (
                            <code className="vault-masked">••••••••••••••••••••••••</code>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
