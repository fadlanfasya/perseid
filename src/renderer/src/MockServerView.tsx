import { useEffect, useState } from 'react'
import type { Collection } from '../../shared/domain'
import type { MockRequestLog, MockServerStatus } from '../../shared/ipc'

interface MockServerViewProps {
  collections: Collection[]
  initialCollectionId?: string | null
  onSaveWorkspace?: () => Promise<unknown>
  onNotify?: (message: string) => void
}

function formatTime(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString()
}

export function MockServerView({
  collections,
  initialCollectionId,
  onSaveWorkspace,
  onNotify
}: MockServerViewProps) {
  const [collectionId, setCollectionId] = useState<string>(initialCollectionId || collections[0]?.id || '')
  const [port, setPort] = useState<number>(4010)
  const [latencyMs, setLatencyMs] = useState<number>(0)
  const [enableCors, setEnableCors] = useState<boolean>(true)
  const [status, setStatus] = useState<MockServerStatus | null>(null)
  const [logs, setLogs] = useState<MockRequestLog[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copiedUrl, setCopiedUrl] = useState(false)

  useEffect(() => {
    if (initialCollectionId && collections.some((c) => c.id === initialCollectionId)) {
      setCollectionId(initialCollectionId)
    } else if (!collectionId && collections.length > 0) {
      setCollectionId(collections[0].id)
    }
  }, [initialCollectionId, collections, collectionId])

  useEffect(() => {
    let active = true
    window.perseid?.getMockServerStatus?.()
      .then((st) => {
        if (!active) return
        setStatus(st)
        setLogs(st.recentLogs ?? [])
        if (st.running && st.collectionId) {
          setCollectionId(st.collectionId)
          if (st.port) setPort(st.port)
          if (st.latencyMs !== undefined) setLatencyMs(st.latencyMs)
          setEnableCors(st.enableCors)
        }
      })
      .catch(() => { /* ignore */ })

    const unsub = window.perseid?.onMockServerLog?.((entry) => {
      if (!active) return
      setLogs((prev) => [entry, ...prev].slice(0, 200))
    })
    return () => {
      active = false
      unsub?.()
    }
  }, [])

  async function handleStart() {
    if (!collectionId || !window.perseid?.startMockServer || busy) return
    setBusy(true)
    setError(null)
    try {
      if (onSaveWorkspace) {
        await onSaveWorkspace()
      }
      const next = await window.perseid.startMockServer({
        collectionId,
        port,
        latencyMs,
        enableCors
      })
      setStatus(next)
      setLogs(next.recentLogs ?? [])
      if (next.error) {
        setError(next.error)
      } else if (next.running) {
        onNotify?.(`Mock server listening at ${next.baseUrl}`)
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to start mock server.')
    } finally {
      setBusy(false)
    }
  }

  async function handleStop() {
    if (!window.perseid?.stopMockServer || busy) return
    setBusy(true)
    setError(null)
    try {
      const next = await window.perseid.stopMockServer()
      setStatus(next)
      onNotify?.('Local mock server stopped.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to stop mock server.')
    } finally {
      setBusy(false)
    }
  }

  const isRunning = Boolean(status?.running)
  const routes = status?.routes ?? []

  return (
    <div className="mock-workspace">
      <section className="mock-config-panel">
        <div className="panel-heading">
          <div><h2>Local Mock Server</h2></div>
          <span className={`mock-status-pill ${isRunning ? 'is-live' : ''}`}>
            {isRunning ? `LIVE :${status?.port}` : 'Stopped'}
          </span>
        </div>

        <div className="mock-config-body">
          <p className="mock-intro">
            Spin up a zero-dependency local HTTP mock server powered by Go directly from any Collection. Requests with saved <strong>Response Examples</strong> serve their exact status, headers, and body.
          </p>

          <label className="field">
            <span>Collection to mock</span>
            <select
              value={collectionId}
              disabled={busy}
              onChange={(event) => setCollectionId(event.target.value)}
            >
              {collections.length === 0 ? (
                <option value="">No collections available</option>
              ) : (
                collections.map((c) => (
                  <option value={c.id} key={c.id}>{c.name}</option>
                ))
              )}
            </select>
          </label>

          <div className="mock-num-grid">
            <label className="field">
              <span>Port (127.0.0.1)</span>
              <input
                type="number"
                min={1024}
                max={65535}
                value={port}
                disabled={busy}
                onChange={(event) => {
                  const val = event.target.valueAsNumber
                  if (!Number.isNaN(val)) setPort(Math.max(0, Math.min(65535, Math.round(val))))
                }}
              />
            </label>
            <label className="field">
              <span>Simulated latency (ms)</span>
              <input
                type="number"
                min={0}
                max={10000}
                step={50}
                value={latencyMs}
                disabled={busy}
                onChange={(event) => {
                  const val = event.target.valueAsNumber
                  if (!Number.isNaN(val)) setLatencyMs(Math.max(0, Math.min(10000, Math.round(val))))
                }}
              />
            </label>
          </div>

          <label className="extract-secret">
            <input
              type="checkbox"
              checked={enableCors}
              disabled={busy}
              onChange={(event) => setEnableCors(event.target.checked)}
            />
            <span>Enable CORS headers (Access-Control-Allow-Origin: *)</span>
          </label>

          <div className="button-row">
            {isRunning ? (
              <>
                <button
                  type="button"
                  className="button button-small"
                  disabled={busy || !collectionId}
                  onClick={() => { void handleStart() }}
                >
                  Restart / Reload
                </button>
                <button
                  type="button"
                  className="button button-small button-danger"
                  disabled={busy}
                  onClick={() => { void handleStop() }}
                >
                  Stop server
                </button>
              </>
            ) : (
              <button
                type="button"
                className="button"
                disabled={busy || !collectionId || collections.length === 0}
                onClick={() => { void handleStart() }}
              >
                {busy ? 'Starting…' : 'Start mock server'}
              </button>
            )}
          </div>

          {error && <div className="request-error" role="alert">{error}</div>}

          {isRunning && status?.baseUrl && (
            <div className="mock-endpoint-card">
              <div>
                <small>Mock Base URL</small>
                <code>{status.baseUrl}</code>
              </div>
              <button
                type="button"
                className="button button-small button-secondary"
                onClick={() => {
                  if (typeof navigator === 'undefined' || !navigator.clipboard) return
                  void navigator.clipboard.writeText(status.baseUrl ?? '').then(() => {
                    setCopiedUrl(true)
                    window.setTimeout(() => setCopiedUrl(false), 1400)
                  })
                }}
              >
                {copiedUrl ? 'Copied' : 'Copy URL'}
              </button>
            </div>
          )}

          <div className="mock-tip-box">
            <strong>Tip:</strong> Switch between saved examples on the fly by passing <code>?_mockStatus=404</code> or header <code>X-Mock-Status: 404</code>. Dynamic segments like <code>:id</code>, <code>{'{id}'}</code>, and <code>{'{{id}}'}</code> match automatically.
          </div>
        </div>
      </section>

      <section className="mock-runtime-panel">
        <div className="mock-split-panes">
          <div className="mock-routes-pane">
            <div className="panel-heading">
              <div><h2>Registered Routes <span className="count-badge">{routes.length}</span></h2></div>
              {status?.collectionName && <small className="mock-col-label">{status.collectionName}</small>}
            </div>
            <div className="mock-pane-scroll">
              {routes.length === 0 ? (
                <div className="empty-state compact">
                  <strong>{isRunning ? 'No routes in this collection' : 'Server not started'}</strong>
                  <p>{isRunning ? 'Add requests to the collection and click Reload.' : 'Choose a collection on the left and start the mock server.'}</p>
                </div>
              ) : (
                <div className="mock-routes-list">
                  {routes.map((rt, idx) => (
                    <div className="mock-route-row" key={`${rt.requestId}-${idx}`}>
                      <span className={`method-badge method-${rt.method.toLowerCase()}`}>{rt.method}</span>
                      <div className="mock-route-main">
                        <code>{rt.path}</code>
                        <small>{rt.requestName}</small>
                      </div>
                      <div className="mock-route-badges">
                        {rt.exampleCount > 0 ? (
                          rt.statuses.map((st) => (
                            <span key={st} className={`response-status ${st >= 200 && st < 400 ? 'ok' : 'bad'}`}>
                              {st}
                            </span>
                          ))
                        ) : (
                          <span className="mock-auto-pill">Auto 200</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="mock-logs-pane">
            <div className="panel-heading">
              <div><h2>Live Request Log <span className="count-badge">{logs.length}</span></h2></div>
              <button
                type="button"
                className="button button-small button-secondary"
                disabled={logs.length === 0}
                onClick={() => setLogs([])}
              >
                Clear
              </button>
            </div>
            <div className="mock-pane-scroll">
              {logs.length === 0 ? (
                <div className="empty-state compact">
                  <strong>Waiting for requests</strong>
                  <p>{isRunning ? `Send HTTP requests to ${status?.baseUrl} to watch them arrive live.` : 'Start the mock server to capture incoming traffic.'}</p>
                </div>
              ) : (
                <div className="mock-log-list">
                  {logs.map((entry) => (
                    <div className={`mock-log-row ${entry.matched ? '' : 'is-unmatched'}`} key={entry.id}>
                      <span className="mock-log-time">{formatTime(entry.timestamp)}</span>
                      <span className={`method-badge method-${entry.method.toLowerCase()}`}>{entry.method}</span>
                      <code className="mock-log-path">
                        {entry.path}{entry.query ? `?${entry.query}` : ''}
                      </code>
                      <span className={`response-status ${entry.status >= 200 && entry.status < 400 ? 'ok' : 'bad'}`}>
                        {entry.status}
                      </span>
                      <span className="mock-log-meta">
                        {entry.matched
                          ? (entry.exampleName || entry.matchedRequestName || 'matched')
                          : '404 unmatched'}
                      </span>
                      <span className="mock-log-dur">{entry.durationMs} ms</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  )
}
