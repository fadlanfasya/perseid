import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { clearNodeOAuth2Cache, executeHttpRequest } from '../src/main/http-engine'
import { executeSequence } from '../src/main/sequence-runner'
import { validateRequestDefinition } from '../src/main/workspace-validation'
import { generateCodeSnippet } from '../src/shared/code-snippets'
import type { Collection, RequestDefinition } from '../src/shared/domain'
import { exportCollectionDocsAsMarkdown } from '../src/shared/report-export'
import type { SequenceDefinition } from '../src/shared/testing'

describe('Core API Client features: OAuth 2.0, Response Examples, and Runtime Variable Inspector', () => {
  let server: http.Server
  let baseUrl = ''
  let tokenCallCount = 0

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/oauth/token' && req.method === 'POST') {
        tokenCallCount += 1
        let body = ''
        req.on('data', (chunk) => { body += chunk.toString() })
        req.on('end', () => {
          const params = new URLSearchParams(body)
          const grantType = params.get('grant_type')
          const clientId = params.get('client_id')
          const clientSecret = params.get('client_secret')
          if (grantType === 'client_credentials' && clientId === 'demo-client' && clientSecret === 'demo-secret-xyz') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
              access_token: 'oauth_tok_secret_value_12345',
              token_type: 'Bearer',
              expires_in: 3600,
              scope: params.get('scope') ?? 'read:api'
            }))
            return
          }
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'invalid_client', error_description: 'Bad credentials' }))
        })
        return
      }

      if (url.pathname === '/protected') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          authorization: req.headers.authorization ?? '',
          orderId: 'ord_7788',
          secretCode: 'shh_top_secret'
        }))
        return
      }

      res.writeHead(404)
      res.end()
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`
        }
        resolve()
      })
    })
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('fetches, caches, and redacts OAuth 2.0 Client Credentials tokens automatically', async () => {
    clearNodeOAuth2Cache()
    tokenCallCount = 0

    const req: RequestDefinition = {
      id: 'req-oauth',
      name: 'Protected Endpoint',
      method: 'GET',
      url: `${baseUrl}/protected`,
      query: [],
      headers: [],
      auth: {
        type: 'oauth2',
        grantType: 'client_credentials',
        tokenUrl: `${baseUrl}/oauth/token`,
        clientId: 'demo-client',
        clientSecretId: 'sec-client',
        scope: 'read:orders',
        headerPrefix: 'Bearer',
        clientAuth: 'body'
      },
      body: { type: 'none' },
      timeoutMs: 5000
    }

    validateRequestDefinition(req)

    const runtime = {
      variables: new Map<string, string>(),
      secretsById: new Map<string, string>([['sec-client', 'demo-secret-xyz']]),
      secretValues: ['demo-secret-xyz'],
      historyLimit: 50
    }

    const first = await executeHttpRequest(req, runtime)
    expect(first.response.status).toBe(200)
    expect(JSON.parse(first.response.bodyPreview).authorization).toBe('Bearer oauth_tok_secret_value_12345')
    expect(first.redactionValues).toContain('oauth_tok_secret_value_12345')
    expect(tokenCallCount).toBe(1)

    // Second call should reuse cached token
    const second = await executeHttpRequest(req, runtime)
    expect(second.response.status).toBe(200)
    expect(tokenCallCount).toBe(1)

    // Code snippet keeps token as placeholder
    const snippet = generateCodeSnippet(req, 'curl')
    expect(snippet.code).toContain('Bearer <OAUTH2_ACCESS_TOKEN>')
    expect(snippet.code).not.toContain('oauth_tok_secret_value_12345')
  })

  it('validates saved response examples and exports them in collection Markdown docs', () => {
    const req: RequestDefinition = {
      id: 'req-ex',
      name: 'Get Order',
      method: 'GET',
      url: 'https://api.example.com/orders/1',
      query: [],
      headers: [],
      auth: { type: 'none' },
      body: { type: 'none' },
      examples: [
        {
          id: 'ex-1',
          name: '200 OK',
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: '{"id":"ord_1","status":"paid"}',
          createdAt: '2026-12-24T00:00:00.000Z'
        },
        {
          id: 'ex-2',
          name: '404 Not Found',
          status: 404,
          headers: { 'content-type': 'application/json' },
          body: '{"error":"Order not found"}',
          createdAt: '2026-12-24T00:00:00.000Z'
        }
      ],
      timeoutMs: 5000
    }

    validateRequestDefinition(req)

    const col: Collection = {
      id: 'col-1',
      name: 'Orders API',
      folders: [],
      requests: [req]
    }
    const md = exportCollectionDocsAsMarkdown(col)
    expect(md).toContain('**Response Examples**')
    expect(md).toContain('**200 OK** (`200`)')
    expect(md).toContain('"status":"paid"')
    expect(md).toContain('**404 Not Found** (`404`)')
  })

  it('captures per-step runtime variable snapshots with sources and redacts secrets', async () => {
    const req: RequestDefinition = {
      id: 'req-vars',
      name: 'Fetch Order',
      method: 'GET',
      url: `${baseUrl}/protected`,
      query: [],
      headers: [],
      auth: { type: 'none' },
      body: { type: 'none' },
      timeoutMs: 5000
    }
    const seq: SequenceDefinition = {
      id: 'seq-vars',
      name: 'Variable Snapshot Flow',
      steps: [
        {
          id: 's1',
          requestId: req.id,
          extractions: [
            { id: 'e1', variable: 'orderId', source: 'json', path: 'orderId' },
            { id: 'e2', variable: 'secretCode', source: 'json', path: 'secretCode', secret: true }
          ],
          assertions: [{ id: 'a1', source: 'status', operator: 'equals', expected: 200 }]
        }
      ]
    }

    const report = await executeSequence({
      runId: 'run-vars',
      sequence: seq,
      collections: [{ id: 'c1', name: 'Orders', folders: [], requests: [req] }],
      runtime: {
        variables: new Map([['envName', 'staging'], ['apiKey', 'super_secret_env_key']]),
        secretsById: new Map(),
        secretKeys: new Set(['apiKey']),
        secretValues: ['super_secret_env_key'],
        historyLimit: 20
      },
      seedVariables: { seededId: 'seed-42' }
    })

    expect(report.status).toBe('passed')
    const vars = report.steps[0].variables ?? []
    expect(vars.find((v) => v.key === 'envName')).toEqual({ key: 'envName', value: 'staging', source: 'environment', redacted: false })
    expect(vars.find((v) => v.key === 'seededId')).toEqual({ key: 'seededId', value: 'seed-42', source: 'seed', redacted: false })
    expect(vars.find((v) => v.key === 'orderId')).toEqual({ key: 'orderId', value: 'ord_7788', source: 'extracted', redacted: false })
    expect(vars.find((v) => v.key === 'apiKey')).toEqual({ key: 'apiKey', source: 'environment', redacted: true })
    expect(vars.find((v) => v.key === 'secretCode')).toEqual({ key: 'secretCode', source: 'extracted', redacted: true })
    expect(JSON.stringify(report)).not.toContain('super_secret_env_key')
    expect(JSON.stringify(report)).not.toContain('shh_top_secret')
  })
})
