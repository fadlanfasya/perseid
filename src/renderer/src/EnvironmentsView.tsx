import { useEffect, useState } from 'react'
import type { Environment } from '../../shared/domain'
import { createEnvironment, createEnvironmentVariable } from './workspace-utils'

interface EnvironmentsViewProps {
  environments: Environment[]
  activeEnvironmentId: string | null
  onChange: (mutator: (environments: Environment[]) => void) => void
  onDelete: (id: string) => void
  onSecretChange: (id: string, value: string | null) => void
}

export function EnvironmentsView({
  environments,
  activeEnvironmentId,
  onChange,
  onDelete,
  onSecretChange
}: EnvironmentsViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(() => activeEnvironmentId ?? environments[0]?.id ?? null)

  useEffect(() => {
    if (selectedId && environments.some((environment) => environment.id === selectedId)) return
    setSelectedId(activeEnvironmentId ?? environments[0]?.id ?? null)
  }, [environments, activeEnvironmentId, selectedId])

  const selected = environments.find((environment) => environment.id === selectedId)

  function addEnvironment() {
    const environment = createEnvironment()
    onChange((draft) => { draft.push(environment) })
    setSelectedId(environment.id)
  }

  return (
    <div className="workspace-grid">
      <section className="collection-panel">
        <div className="panel-heading">
           <div><h2>Environments</h2></div>
          <button type="button" className="button button-small" onClick={addEnvironment}>+ New</button>
        </div>
        <div className="environment-list">
          {environments.length === 0 ? (
            <div className="empty-state compact"><strong>No environments</strong><p>Add one for local, staging, or production variables.</p></div>
          ) : environments.map((environment) => (
            <button type="button" className={`environment-row ${selectedId === environment.id ? 'selected' : ''}`} key={environment.id} onClick={() => setSelectedId(environment.id)}>
              <span><strong>{environment.name}</strong><small>{environment.variables.length} variables</small></span>
              {activeEnvironmentId === environment.id && <span className="active-badge">Active</span>}
            </button>
          ))}
        </div>
      </section>

      <section className="editor-panel">
        {!selected ? (
           <div className="empty-state"><h2>Select an environment</h2><p>Manage reusable values and encrypted secrets for your requests.</p></div>
        ) : (
          <div className="editor-content">
            <div className="editor-heading">
               <div><h2>{selected.name}</h2></div>
              <button type="button" className="button" onClick={() => {
                onChange((draft) => {
                  draft.find((entry) => entry.id === selected.id)?.variables.push(createEnvironmentVariable())
                })
              }}>Add variable</button>
            </div>
            <label className="field environment-name"><span>Name</span><input value={selected.name} onChange={(event) => {
              const value = event.target.value
              onChange((draft) => {
                const environment = draft.find((entry) => entry.id === selected.id)
                if (environment) environment.name = value
              })
            }} /></label>

            <div className="variables-table">
              <div className="variable-header"><span>Enabled</span><span>Key</span><span>Value</span><span>Secret</span><span /></div>
              {selected.variables.length === 0 ? (
                <div className="empty-variables">No variables yet. Add a value such as <code>baseUrl</code> or <code>token</code>.</div>
              ) : selected.variables.map((variable) => (
                <div className="variable-row" key={variable.id}>
                  <input type="checkbox" aria-label={`Enable ${variable.key || 'variable'}`} checked={variable.enabled} onChange={(event) => {
                    const checked = event.target.checked
                    onChange((draft) => {
                      const item = draft.find((entry) => entry.id === selected.id)?.variables.find((entry) => entry.id === variable.id)
                      if (item) item.enabled = checked
                    })
                  }} />
                  <input aria-label="Variable key" placeholder="baseUrl" value={variable.key} onChange={(event) => {
                    const value = event.target.value
                    onChange((draft) => {
                      const item = draft.find((entry) => entry.id === selected.id)?.variables.find((entry) => entry.id === variable.id)
                      if (item) item.key = value
                    })
                  }} />
                  <div className="secret-value-field">
                    <input aria-label="Variable value" type={variable.secret ? 'password' : 'text'} autoComplete="off" placeholder={variable.secret && variable.hasValue ? 'Saved secret — enter to replace' : 'Value'} value={variable.value} onChange={(event) => {
                      const value = event.target.value
                      onChange((draft) => {
                        const item = draft.find((entry) => entry.id === selected.id)?.variables.find((entry) => entry.id === variable.id)
                        if (item) item.value = value
                      })
                      if (variable.secret) onSecretChange(variable.id, value)
                    }} />
                    {variable.secret && (variable.hasValue || variable.value) && <button type="button" className="clear-secret" onClick={() => {
                      onChange((draft) => {
                        const item = draft.find((entry) => entry.id === selected.id)?.variables.find((entry) => entry.id === variable.id)
                        if (item) {
                          item.value = ''
                          item.hasValue = false
                        }
                      })
                      onSecretChange(variable.id, null)
                    }}>Clear</button>}
                  </div>
                  <label className="secret-checkbox"><input type="checkbox" checked={variable.secret} onChange={(event) => {
                    const checked = event.target.checked
                    onChange((draft) => {
                      const item = draft.find((entry) => entry.id === selected.id)?.variables.find((entry) => entry.id === variable.id)
                      if (item) {
                        item.secret = checked
                        item.hasValue = false
                      }
                    })
                    onSecretChange(variable.id, checked ? variable.value : null)
                  }} /><span>Secret</span></label>
                  <button type="button" className="icon-button" aria-label={`Remove ${variable.key || 'variable'}`} onClick={() => {
                    onChange((draft) => {
                      const environment = draft.find((entry) => entry.id === selected.id)
                      const index = environment?.variables.findIndex((entry) => entry.id === variable.id) ?? -1
                      if (environment && index >= 0) environment.variables.splice(index, 1)
                    })
                    onSecretChange(variable.id, null)
                  }}>×</button>
                </div>
              ))}
            </div>
            <div className="phase-note"><strong>Secrets stay in the main process.</strong><p>Values marked secret are encrypted with the operating system before they reach disk. Saved ciphertext is never returned to this editor.</p></div>
            <div className="danger-zone"><div><strong>Delete environment</strong><p>Remove this environment and all of its variables.</p></div><button type="button" className="button button-danger" onClick={() => {
              onDelete(selected.id)
              setSelectedId(null)
            }}>Delete</button></div>
          </div>
        )}
      </section>
    </div>
  )
}
