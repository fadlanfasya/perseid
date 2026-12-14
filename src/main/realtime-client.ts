import type { RealtimeConnectInput, RealtimeStreamEvent } from '../shared/ipc'

interface ActiveRealtimeSession {
  close: () => void
  send?: (payload: string) => void
}

export class RealtimeManager {
  private readonly sessions = new Map<string, ActiveRealtimeSession>()

  connect(input: RealtimeConnectInput, emit: (event: RealtimeStreamEvent) => void): void {
    this.disconnect(input.sessionId)
    const urlStr = input.url.trim()
    let parsed: URL
    try {
      parsed = new URL(urlStr)
    } catch {
      emit({
        sessionId: input.sessionId,
        kind: 'error',
        data: 'Invalid endpoint URL.',
        timestamp: new Date().toISOString()
      })
      return
    }

    if (input.protocol === 'ws') {
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        emit({
          sessionId: input.sessionId,
          kind: 'error',
          data: 'WebSocket URL must start with ws:// or wss://.',
          timestamp: new Date().toISOString()
        })
        return
      }
      this.connectWebSocket(input.sessionId, parsed.href, emit)
      return
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      emit({
        sessionId: input.sessionId,
        kind: 'error',
        data: 'SSE URL must start with http:// or https://.',
        timestamp: new Date().toISOString()
      })
      return
    }
    this.connectSse(input.sessionId, parsed.href, input.headers ?? {}, emit)
  }

  private connectWebSocket(
    sessionId: string,
    url: string,
    emit: (event: RealtimeStreamEvent) => void
  ): void {
    const WsCtor = globalThis.WebSocket
    if (typeof WsCtor !== 'function') {
      emit({
        sessionId,
        kind: 'error',
        data: 'WebSocket client is unavailable in this runtime.',
        timestamp: new Date().toISOString()
      })
      return
    }

    emit({
      sessionId,
      kind: 'status',
      status: 'connecting',
      data: `Connecting to ${url}…`,
      timestamp: new Date().toISOString()
    })

    const socket = new WsCtor(url)
    this.sessions.set(sessionId, {
      close: () => {
        try {
          socket.close()
        } catch {
          // ignore
        }
      },
      send: (payload: string) => {
        if (socket.readyState !== WsCtor.OPEN) {
          throw new Error('WebSocket is not open.')
        }
        socket.send(payload)
        emit({
          sessionId,
          kind: 'message',
          direction: 'out',
          data: payload,
          timestamp: new Date().toISOString()
        })
      }
    })

    socket.addEventListener('open', () => {
      emit({
        sessionId,
        kind: 'status',
        status: 'open',
        data: 'WebSocket connected.',
        timestamp: new Date().toISOString()
      })
    })

    socket.addEventListener('message', (event) => {
      const text = typeof event.data === 'string' ? event.data : String(event.data)
      emit({
        sessionId,
        kind: 'message',
        direction: 'in',
        data: text,
        timestamp: new Date().toISOString()
      })
    })

    socket.addEventListener('error', () => {
      emit({
        sessionId,
        kind: 'error',
        data: 'WebSocket connection error.',
        timestamp: new Date().toISOString()
      })
    })

    socket.addEventListener('close', (event) => {
      this.sessions.delete(sessionId)
      emit({
        sessionId,
        kind: 'status',
        status: 'closed',
        data: `Disconnected (code ${event.code}${event.reason ? `: ${event.reason}` : ''}).`,
        timestamp: new Date().toISOString()
      })
    })
  }

  private connectSse(
    sessionId: string,
    url: string,
    customHeaders: Record<string, string>,
    emit: (event: RealtimeStreamEvent) => void
  ): void {
    const controller = new AbortController()
    this.sessions.set(sessionId, {
      close: () => controller.abort()
    })

    emit({
      sessionId,
      kind: 'status',
      status: 'connecting',
      data: `Subscribing to SSE ${url}…`,
      timestamp: new Date().toISOString()
    })

    const headers = new Headers(customHeaders)
    if (!headers.has('accept')) headers.set('Accept', 'text/event-stream')
    headers.set('Cache-Control', 'no-cache')

    void (async () => {
      try {
        const response = await fetch(url, {
          method: 'GET',
          headers,
          signal: controller.signal
        })
        if (!response.ok || !response.body) {
          emit({
            sessionId,
            kind: 'error',
            data: `SSE connection failed with HTTP ${response.status}.`,
            timestamp: new Date().toISOString()
          })
          emit({
            sessionId,
            kind: 'status',
            status: 'closed',
            data: 'Stream closed.',
            timestamp: new Date().toISOString()
          })
          this.sessions.delete(sessionId)
          return
        }

        emit({
          sessionId,
          kind: 'status',
          status: 'open',
          data: `SSE stream open (HTTP ${response.status}).`,
          timestamp: new Date().toISOString()
        })

        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let currentEvent = 'message'
        let dataLines: string[] = []

        const flushEvent = () => {
          if (dataLines.length === 0) return
          emit({
            sessionId,
            kind: 'message',
            direction: 'in',
            eventType: currentEvent,
            data: dataLines.join('\n'),
            timestamp: new Date().toISOString()
          })
          currentEvent = 'message'
          dataLines = []
        }

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() ?? ''

          for (const line of lines) {
            if (line === '') {
              flushEvent()
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim() || 'message'
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart())
            }
          }
        }
        flushEvent()
      } catch (error) {
        if (!controller.signal.aborted) {
          emit({
            sessionId,
            kind: 'error',
            data: error instanceof Error ? error.message : 'SSE stream error.',
            timestamp: new Date().toISOString()
          })
        }
      } finally {
        this.sessions.delete(sessionId)
        emit({
          sessionId,
          kind: 'status',
          status: 'closed',
          data: 'SSE stream disconnected.',
          timestamp: new Date().toISOString()
        })
      }
    })()
  }

  send(sessionId: string, payload: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session?.send) return false
    session.send(payload)
    return true
  }

  disconnect(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session) return false
    this.sessions.delete(sessionId)
    session.close()
    return true
  }

  disconnectAll(): void {
    for (const session of this.sessions.values()) {
      session.close()
    }
    this.sessions.clear()
  }
}
