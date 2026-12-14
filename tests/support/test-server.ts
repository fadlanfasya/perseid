import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

interface User {
  id: string
  name: string
  email: string
}

export interface TestApi {
  baseUrl: string
  close(): Promise<void>
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const content = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(content),
    'Cache-Control': 'no-store'
  })
  response.end(content)
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function readText(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

export async function startTestServer(port = 0): Promise<TestApi> {
  const users: User[] = [
    { id: 'usr_001', name: 'Ada Lovelace', email: 'ada@example.test' },
    { id: 'usr_002', name: 'Grace Hopper', email: 'grace@example.test' }
  ]

  const server = createServer((request, response) => {
    void (async () => {
      const method = request.method ?? 'GET'
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(response, 200, { status: 'ok' })
        return
      }

      if (pathname === '/api/echo') {
        const body = await readText(request)
        sendJson(response, 200, {
          method,
          url: request.url,
          authorization: request.headers.authorization ?? null,
          apiKey: request.headers['x-api-key'] ?? null,
          testHeader: request.headers['x-test'] ?? null,
          contentType: request.headers['content-type'] ?? null,
          body
        })
        return
      }

      if (pathname === '/api/users') {
        if (method === 'GET') {
          sendJson(response, 200, users)
          return
        }

        if (method === 'POST') {
          const body = await readJson(request)
          if (typeof body !== 'object' || body === null) {
            sendJson(response, 400, { message: 'A JSON object is required.' })
            return
          }

          const { name, email } = body as Record<string, unknown>
          if (typeof name !== 'string' || typeof email !== 'string' || !name || !email) {
            sendJson(response, 400, { message: 'The name and email fields are required.' })
            return
          }

          const user = { id: `usr_${String(users.length + 1).padStart(3, '0')}`, name, email }
          users.push(user)
          sendJson(response, 201, user)
          return
        }
      }

      const userMatch = pathname.match(/^\/api\/users\/([^/]+)$/)
      if (method === 'GET' && userMatch) {
        const user = users.find((entry) => entry.id === decodeURIComponent(userMatch[1]))
        if (!user) {
          sendJson(response, 404, { message: 'User not found.' })
          return
        }
        sendJson(response, 200, user)
        return
      }

      sendJson(response, 404, { message: 'Route not found.' })
    })().catch((error: unknown) => {
      const message = error instanceof SyntaxError ? 'Malformed JSON body.' : 'Internal test server error.'
      sendJson(response, error instanceof SyntaxError ? 400 : 500, { message })
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })

  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
      server.closeAllConnections()
    })
  }
}
