import { useEffect, useRef, useState } from 'react'
import type { RealtimeStreamEvent } from '../../shared/ipc'
import { createId } from './workspace-utils'

interface LogItem {
  id: string
  kind: RealtimeStreamEvent['kind']
  direction?: 'in' | 'out'
  eventType?: string
  data: string
  timestamp: string
}

function formatMessage(data: string): string {
  try {
    return JSON.stringify(JSON.parse(data), null, 2)
  } catch {
    return data
  }
}

export function RealtimeView() {
  const [protocol, setProtocol] = useState<'ws' | 'sse'>('ws')
  const [url, setUrl] = useState('ws://127.0.0.1:8787')
  const [status, setStatus] = useState<'closed' | 'connecting' | 'open'>('closed')
  const [payload, setPayload] = useState('{\n  "type": "ping"\n}')
  const [logs, setLogs] = useState<LogItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const sessionIdRef = useRef<string>(createId())

  useEffect(() => {
    if (!window.perseid?.onRealtimeEvent) return
    const unsubscribe = window.perseid.onRealtimeEvent((event) => {
      if (event.sessionId !== sessionIdRef.current) return
      if (event.kind === 'status' && event.status) {
        setStatus(event.status)
      }
      if (event.kind === 'error') {
        setError(event.data)
      }
      setLogs((current) => [
        {
          id: createId(),
          kind: event.kind,
          direction: event.direction,
          eventType: event.eventType,
          data: event.data,
          timestamp: event.timestamp
        },
        ...current.slice(0, 199)
      ])
    })
    return () => {
      unsubscribe()
      void window.perseid?.realtimeDisconnect(sessionIdRef.current)
    }
  }, [])

  async function handleConnect() {
    if (!window.perseid?.realtimeConnect) {
      setError('Realtime bridge is unavailable. Restart Electron dev server to enable streams.')
      return
    }
    setError(null)
    try {
      await window.perseid.realtimeConnect({
        sessionId: sessionIdRef.current,
        protocol,
        url
      })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to connect.')
    }
  }

  async function handleDisconnect() {
    if (!window.perseid?.realtimeDisconnect) return
    await window.perseid.realtimeDisconnect(sessionIdRef.current)
    setStatus('closed')
  }

  async function handleSend() {
    if (!window.perseid?.realtimeSend || status !== 'open' || protocol !== 'ws') return
    setError(null)
    try {
      const ok = await window.perseid.realtimeSend({
        sessionId: sessionIdRef.current,
        payload
      })
      if (!ok) setError('Socket is not open.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Failed to send message.')
    }
  }

  return (
    <div className="realtime-page">
      <header className="realtime-bar">
        <div className="realtime-command">
          <select
            aria-label="Realtime protocol"
            value={protocol}
            disabled={status !== 'closed'}
            onChange={(event) => {
              const next = event.target.value as 'ws' | 'sse'
              setProtocol(next)
              if (next === 'ws' && url.startsWith('http')) {
                setUrl(url.replace(/^http/, 'ws'))
              } else if (next === 'sse' && url.startsWith('ws')) {
                setUrl(url.replace(/^ws/, 'http'))
              }
            }}
          >
            <option value="ws">WebSocket</option>
            <option value="sse">SSE Stream</option>
          </select>
          <input
            aria-label="Stream endpoint URL"
            placeholder={protocol === 'ws' ? 'wss://echo.websocket.events' : 'http://127.0.0.1:8787/events'}
            value={url}
            disabled={status !== 'closed'}
            onChange={(event) => setUrl(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && status === 'closed') {
                event.preventDefault()
                void handleConnect()
              }
            }}
          />
          {status === 'closed' ? (
            <button type="button" className="button button-small" onClick={() => { void handleConnect() }}>
              Connect
            </button>
          ) : (
            <button type="button" className="button button-small button-danger" onClick={() => { void handleDisconnect() }}>
              Disconnect
            </button>
          )}
        </div>
        <div className="button-row">
          <span className={`run-status ${status === 'open' ? 'run-passed' : status === 'connecting' ? 'run-cancelled' : 'run-skipped'}`}>
            {status}
          </span>
          <button
            type="button"
            className="button button-small button-secondary"
            disabled={logs.length === 0}
            onClick={() => setLogs([])}
          >
            Clear log
          </button>
        </div>
      </header>

      {error && <div className="request-error realtime-error" role="alert">{error}</div>}

      <div className={`realtime-grid ${protocol === 'ws' ? 'with-composer' : ''}`}>
        {protocol === 'ws' && (
          <section className="realtime-composer">
            <div className="realtime-pane-head">
              <strong>Send message</strong>
              <button
                type="button"
                className="button button-small"
                disabled={status !== 'open' || !payload.length}
                onClick={() => { void handleSend() }}
              >
                Send
              </button>
            </div>
            <textarea
              aria-label="WebSocket message payload"
              className="script-input realtime-textarea"
              rows={10}
              spellCheck={false}
              value={payload}
              onChange={(event) => setPayload(event.target.value)}
            />
          </section>
        )}

        <section className="realtime-log-pane">
          <div className="realtime-pane-head">
            <strong>Live events ({logs.length})</strong>
            <small>{protocol === 'ws' ? 'Incoming and outgoing WebSocket frames' : 'Server-Sent Events stream'}</small>
          </div>
          <div className="realtime-log-list">
            {logs.length === 0 ? (
              <div className="empty-state compact">
                <strong>No messages yet</strong>
                <p>Connect to a {protocol === 'ws' ? 'WebSocket (ws:// or wss://)' : 'Server-Sent Events (http:// or https://)'} endpoint to inspect live frames.</p>
              </div>
            ) : logs.map((entry) => (
              <article className={`realtime-log-row is-${entry.direction ?? entry.kind}`} key={entry.id}>
                <div className="realtime-log-meta">
                  <span className="realtime-dir">
                    {entry.direction === 'in'
                      ? (entry.eventType && entry.eventType !== 'message' ? `IN (${entry.eventType})` : 'IN')
                      : entry.direction === 'out'
                        ? 'OUT'
                        : entry.kind.toUpperCase()}
                  </span>
                  <small>{new Date(entry.timestamp).toLocaleTimeString()}</small>
                </div>
                <pre className="realtime-log-data"><code>{formatMessage(entry.data)}</code></pre>
              </article>
            ))}
          </div>
        </section>
      </div>
    </div>
  )
}
