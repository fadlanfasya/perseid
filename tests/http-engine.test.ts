import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executeHttpRequest, type RuntimeEnvironment } from '../src/main/http-engine'
import { CookieJar } from '../src/main/cookie-jar'
import type { RequestDefinition } from '../src/shared/domain'
import { createRequest } from '../src/renderer/src/workspace-utils'
import { startTestServer, type TestApi } from './support/test-server'

interface EchoPayload {
  method: string
  url: string
  authorization: string | null
  apiKey: string | null
  testHeader: string | null
  contentType: string | null
  body: string
}

const emptyRuntime = (): RuntimeEnvironment => ({
  variables: new Map(),
  secretsById: new Map(),
  secretValues: [],
  historyLimit: 100
})

function echoRequest(): RequestDefinition {
  const request = createRequest()
  request.url = 'http://127.0.0.1/api/echo'
  return request
}

function payload(result: Awaited<ReturnType<typeof executeHttpRequest>>): EchoPayload {
  return JSON.parse(result.response.bodyPreview) as EchoPayload
}

describe('HTTP request engine', () => {
  let api: TestApi

  beforeAll(async () => {
    api = await startTestServer()
  })

  afterAll(async () => {
    await api.close()
  })

  it('interpolates URL, query parameters, and headers from the active environment', async () => {
    const request = echoRequest()
    request.url = '{{baseUrl}}/api/echo'
    request.query = [{ id: 'q', key: 'search', value: '{{term}}', enabled: true }]
    request.headers = [{ id: 'h', key: 'X-Test', value: '{{headerValue}}', enabled: true }]
    const runtime = emptyRuntime()
    runtime.variables = new Map([
      ['baseUrl', api.baseUrl],
      ['term', 'hello world'],
      ['headerValue', 'from-env']
    ])

    const result = await executeHttpRequest(request, runtime)
    expect(result.response.status).toBe(200)
    const echoed = payload(result)
    expect(echoed.url).toContain('search=hello+world')
    expect(echoed.testHeader).toBe('from-env')
  })

  it('adds http:// when a request URL contains a host without a protocol', async () => {
    const request = echoRequest()
    request.url = api.baseUrl.replace(/^https?:\/\//, '') + '/api/echo'

    const result = await executeHttpRequest(request, emptyRuntime())

    expect(result.response.status).toBe(200)
  })

  it('applies Basic, Bearer, and API key authentication from secret IDs', async () => {
    const runtime = emptyRuntime()
    runtime.secretsById = new Map([
      ['basic-password', 'p@ss'],
      ['bearer-token', 'secret-token'],
      ['api-key-value', 'key-123']
    ])

    const basic = echoRequest()
    basic.url = `${api.baseUrl}/api/echo`
    basic.auth = { type: 'basic', username: 'forge', passwordSecretId: 'basic-password' }
    const basicResult = await executeHttpRequest(basic, runtime)
    const basicHeader = `Basic ${Buffer.from('forge:p@ss').toString('base64')}`
    expect(payload(basicResult).authorization).toBe(basicHeader)
    expect(basicResult.redactionValues).toContain(basicHeader)

    const bearer = echoRequest()
    bearer.url = `${api.baseUrl}/api/echo`
    bearer.auth = { type: 'bearer', tokenSecretId: 'bearer-token' }
    expect(payload(await executeHttpRequest(bearer, runtime)).authorization).toBe('Bearer secret-token')

    const apiKey = echoRequest()
    apiKey.url = `${api.baseUrl}/api/echo`
    apiKey.auth = { type: 'apiKey', key: 'X-Api-Key', placement: 'header', valueSecretId: 'api-key-value' }
    expect(payload(await executeHttpRequest(apiKey, runtime)).apiKey).toBe('key-123')

    const queryApiKey = echoRequest()
    queryApiKey.url = `${api.baseUrl}/api/echo`
    queryApiKey.auth = { type: 'apiKey', key: 'api_key', placement: 'query', valueSecretId: 'api-key-value' }
    expect(payload(await executeHttpRequest(queryApiKey, runtime)).url).toContain('api_key=key-123')
  })

  it('sends raw JSON, URL-encoded, and multipart form bodies', async () => {
    const runtime = emptyRuntime()
    runtime.variables = new Map([['name', 'Ada Lovelace']])

    const json = echoRequest()
    json.url = `${api.baseUrl}/api/echo`
    json.method = 'POST'
    json.body = { type: 'raw', format: 'json', content: '{"name":"{{name}}"}' }
    const jsonEcho = payload(await executeHttpRequest(json, runtime))
    expect(jsonEcho.contentType).toContain('application/json')
    expect(jsonEcho.body).toBe('{"name":"Ada Lovelace"}')

    const urlencoded = echoRequest()
    urlencoded.url = `${api.baseUrl}/api/echo`
    urlencoded.method = 'POST'
    urlencoded.body = {
      type: 'urlencoded',
      fields: [{ id: 'f', key: 'name', value: '{{name}}', enabled: true }]
    }
    const urlencodedEcho = payload(await executeHttpRequest(urlencoded, runtime))
    expect(urlencodedEcho.contentType).toContain('application/x-www-form-urlencoded')
    expect(urlencodedEcho.body).toBe('name=Ada+Lovelace')

    const multipart = echoRequest()
    multipart.url = `${api.baseUrl}/api/echo`
    multipart.method = 'POST'
    multipart.body = {
      type: 'multipart',
      fields: [{ type: 'text', id: 'f', key: 'name', value: '{{name}}', enabled: true }]
    }
    const multipartEcho = payload(await executeHttpRequest(multipart, runtime))
    expect(multipartEcho.contentType).toMatch(/^multipart\/form-data; boundary=/)
    expect(multipartEcho.body).toContain('Ada Lovelace')
  })

  it('returns useful errors for unresolved variables and invalid GET bodies', async () => {
    const unresolved = echoRequest()
    unresolved.url = '{{missing}}/api/echo'
    const unresolvedResult = await executeHttpRequest(unresolved, emptyRuntime())
    expect(unresolvedResult.response.error).toContain('Unresolved environment variable')

    const invalidGet = echoRequest()
    invalidGet.url = `${api.baseUrl}/api/echo`
    invalidGet.body = { type: 'raw', format: 'text', content: 'not allowed' }
    const invalidResult = await executeHttpRequest(invalidGet, emptyRuntime())
    expect(invalidResult.response.error).toContain('GET requests cannot include a body')
  })

  it('distinguishes timeouts from user cancellation', async () => {
    const neverRespond: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      const abort = () => reject(new DOMException('Aborted', 'AbortError'))
      if (init?.signal?.aborted) abort()
      else init?.signal?.addEventListener('abort', abort, { once: true })
    })

    const timed = echoRequest()
    timed.timeoutMs = 20
    const timeoutResult = await executeHttpRequest(timed, emptyRuntime(), undefined, neverRespond)
    expect(timeoutResult.response.error).toBe('Request timed out after 20 ms.')
    expect(timeoutResult.cancelled).toBe(false)

    const controller = new AbortController()
    const cancelled = echoRequest()
    cancelled.timeoutMs = 1000
    setTimeout(() => controller.abort(), 15)
    const cancelResult = await executeHttpRequest(cancelled, emptyRuntime(), controller.signal, neverRespond)
    expect(cancelResult.response.error).toBe('Request cancelled.')
    expect(cancelResult.cancelled).toBe(true)
  })

  it('limits large response previews while reporting the full content length', async () => {
    const size = 5 * 1024 * 1024 + 17
    const largeResponseFetch: typeof fetch = async () => new Response('x'.repeat(size), {
      status: 200,
      headers: { 'Content-Length': String(size) }
    })
    const request = echoRequest()
    const result = await executeHttpRequest(request, emptyRuntime(), undefined, largeResponseFetch)
    expect(result.response.truncated).toBe(true)
    expect(result.response.bodyPreview).toHaveLength(5 * 1024 * 1024)
    expect(result.response.sizeBytes).toBe(size)
  })

  it('sends GraphQL query and variables JSON payload and validates invalid variables JSON', async () => {
    const runtime = emptyRuntime()
    runtime.variables = new Map([['userId', '42']])

    const gql = echoRequest()
    gql.url = `${api.baseUrl}/api/echo`
    gql.method = 'POST'
    gql.body = {
      type: 'graphql',
      query: 'query GetUser($id: ID!) { user(id: $id) { id } }',
      variables: '{"id": "{{userId}}"}'
    }
    const echoed = payload(await executeHttpRequest(gql, runtime))
    expect(echoed.contentType).toContain('application/json')
    expect(JSON.parse(echoed.body)).toEqual({
      query: 'query GetUser($id: ID!) { user(id: $id) { id } }',
      variables: { id: '42' }
    })

    const badGql = echoRequest()
    badGql.url = `${api.baseUrl}/api/echo`
    badGql.method = 'POST'
    badGql.body = {
      type: 'graphql',
      query: 'query { ok }',
      variables: '{invalid json'
    }
    const badResult = await executeHttpRequest(badGql, runtime)
    expect(badResult.response.error).toContain('GraphQL variables must be valid JSON')
  })

  it('captures Set-Cookie headers in the CookieJar and sends them on subsequent requests', async () => {
    const jar = new CookieJar()
    const runtime: RuntimeEnvironment = {
      ...emptyRuntime(),
      cookieJar: jar
    }

    let seenCookieHeader: string | null = null
    const mockFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers)
      seenCookieHeader = headers.get('cookie')
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/login')) {
        return new Response('{"ok":true}', {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Set-Cookie': 'session=xyz789; Path=/'
          }
        })
      }
      return new Response('{"me":true}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const login = echoRequest()
    login.url = 'http://127.0.0.1:9999/login'
    await executeHttpRequest(login, runtime, undefined, mockFetch)
    expect(jar.listCookies()).toHaveLength(1)

    const me = echoRequest()
    me.url = 'http://127.0.0.1:9999/me'
    await executeHttpRequest(me, runtime, undefined, mockFetch)
    expect(seenCookieHeader).toBe('session=xyz789')
  })

  it('produces a data URL preview for image/* responses', async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const imageFetch: typeof fetch = async () => new Response(pngBytes, {
      status: 200,
      headers: { 'Content-Type': 'image/png' }
    })
    const req = echoRequest()
    const result = await executeHttpRequest(req, emptyRuntime(), undefined, imageFetch)
    expect(result.response.bodyDataUrl).toBe(`data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`)
  })
})
