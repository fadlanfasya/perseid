import { useEffect, useMemo, useState } from 'react'
import type { HistoryEntry, RequestDefinition } from '../../shared/domain'
import type { ExecuteRequestResult } from '../../shared/ipc'
import { ResponseViewer } from './ResponseViewer'
import { createId } from './workspace-utils'

interface HistoryViewProps {
  entries: HistoryEntry[]
  onClear: () => void
  onReplay?: (request: RequestDefinition, runId: string) => Promise<ExecuteRequestResult>
  onSaveToCollection?: (request: RequestDefinition) => void
}

function timestamp(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export function HistoryView({ entries, onClear, onReplay, onSaveToCollection }: HistoryViewProps) {
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(entries[0]?.id ?? null)
  const [replaying, setReplaying] = useState(false)
  const [replayError, setReplayError] = useState<string | null>(null)
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return entries
    return entries.filter((entry) => [
      entry.request.name,
      entry.request.url,
      entry.request.method,
      entry.response?.status,
      entry.response?.error,
      entry.response?.bodyPreview
    ].some((value) => String(value ?? '').toLowerCase().includes(term)))
  }, [entries, search])

  useEffect(() => {
    if (selectedId && !entries.some((entry) => entry.id === selectedId)) {
      setSelectedId(entries[0]?.id ?? null)
    }
  }, [entries, selectedId])

  const selected = entries.find((entry) => entry.id === selectedId)

  async function handleReplay() {
    if (!selected || !onReplay || replaying) return
    setReplaying(true)
    setReplayError(null)
    try {
      await onReplay(structuredClone(selected.request), createId())
    } catch (reason) {
      setReplayError(reason instanceof Error ? reason.message : 'Unable to replay request.')
    } finally {
      setReplaying(false)
    }
  }

  return (
    <div className="history-grid">
      <section className="collection-panel history-list-panel">
        <div className="panel-heading history-heading">
           <div><h2>History <span className="count-badge">{entries.length}</span></h2></div>
          <button type="button" className="button button-small button-secondary" disabled={entries.length === 0} onClick={() => {
            if (window.confirm('Clear all saved request history?')) onClear()
          }}>Clear</button>
        </div>
        <div className="history-search"><input aria-label="Search request history" placeholder="Search requests…" value={search} onChange={(event) => setSearch(event.target.value)} /></div>
        <div className="history-list">
          {filtered.length === 0 ? (
            <div className="empty-state compact"><strong>{entries.length === 0 ? 'No request history' : 'No matches'}</strong><p>{entries.length === 0 ? 'Requests you send will appear here.' : 'Try a different name, URL, status, or response value.'}</p></div>
          ) : filtered.map((entry) => (
            <button type="button" className={`history-row ${selectedId === entry.id ? 'selected' : ''}`} key={entry.id} onClick={() => { setSelectedId(entry.id); setReplayError(null) }}>
              <div className="history-row-top"><span className={`method-badge method-${entry.request.method.toLowerCase()}`}>{entry.request.method}</span><span className={entry.response?.error ? 'history-error' : 'history-status'}>{entry.response?.error ? 'ERR' : entry.response?.status ?? '—'}</span></div>
              <strong>{entry.request.name}</strong>
              <span className="history-url">{entry.request.url}</span>
              <small>{timestamp(entry.startedAt)}</small>
            </button>
          ))}
        </div>
      </section>

      <section className="history-detail editor-panel">
        {!selected ? (
           <div className="empty-state"><h2>Select a request</h2><p>Choose a history entry to review its saved response.</p></div>
        ) : (
          <div className="history-detail-content">
            <div className="history-detail-heading">
               <div><h2>{selected.request.name}</h2><small>{timestamp(selected.startedAt)}</small></div>
               <div className="button-row">
                 {onSaveToCollection && (
                   <button
                     type="button"
                     className="button button-small button-secondary"
                     onClick={() => onSaveToCollection(selected.request)}
                   >
                     Save to collection
                   </button>
                 )}
                 {onReplay && (
                   <button
                     type="button"
                     className="button button-small"
                     disabled={replaying}
                     onClick={() => { void handleReplay() }}
                   >
                     {replaying ? 'Re-running…' : 'Re-run'}
                   </button>
                 )}
                 <span className={`method-badge method-${selected.request.method.toLowerCase()}`}>{selected.request.method}</span>
               </div>
            </div>
            <div className="history-detail-url">{selected.request.url}</div>
            {replayError && <div className="request-error" role="alert">{replayError}</div>}
            {selected.response && <ResponseViewer key={selected.id} response={selected.response} />}
          </div>
        )}
      </section>
    </div>
  )
}
