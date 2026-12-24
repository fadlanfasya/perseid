import http from 'node:http'
import https from 'node:https'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { AuthConfig, RequestBody, RequestDefinition, ResponseSummary } from '../shared/domain'
import { resolveDynamicVariable } from '../shared/dynamic-variables'
import { normalizeHttpUrl } from '../shared/url'
import type { CookieJar } from './cookie-jar'
import {
  applyBodyFieldOverrides,
  detectMimeType,
  readFileEncoded,
  type BodyFieldOverride
} from './file-encoding'

export interface RuntimeEnvironment {
  variables: ReadonlyMap<string, string>
  secretsById: ReadonlyMap<string, string>
  secretKeys?: ReadonlySet<string>
  secretValues: string[]
  historyLimit: number
  cookieJar?: CookieJar
  allowInsecureTls?: boolean
  proxyUrl?: string
}

export interface HttpExecutionResult {
  response: ResponseSummary
  cancelled: boolean
  redactionValues: string[]
  resolvedUrl?: string
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024
const MAX_IMAGE_PREVIEW_BYTES = 2 * 1024 * 1024

export function interpolateVariables(value: string, variables: ReadonlyMap<string, string>): string {
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, rawKey: string) => {
    const key = rawKey.trim()
    const resolved = variables.get(key)
    if (resolved !== undefined) {
      return resolved
    }
    const dynamicValue = resolveDynamicVariable(key)
    if (dynamicValue !== undefined) {
      return dynamicValue
    }
    throw new Error(`Unresolved environment variable "{{${key}}}".`)
  })
}

interface OAuth2CachedEntry {
  accessToken: string
  expiresAtMs?: number
}

const nodeOAuth2Cache = new Map<string, OAuth2CachedEntry>()

export function clearNodeOAuth2Cache(): void {
  nodeOAuth2Cache.clear()
}

async function resolveNodeOAuth2Token(
  auth: Extract<AuthConfig, { type: 'oauth2' }>,
  variables: ReadonlyMap<string, string>,
  runtime: RuntimeEnvironment,
  signal: AbortSignal,
  fetchRequest: typeof fetch
): Promise<{ prefix: string; token: string }> {
  const prefix = auth.headerPrefix?.trim() || 'Bearer'
  const tokenUrl = interpolateVariables(auth.tokenUrl, variables).trim()
  const clientId = interpolateVariables(auth.clientId, variables).trim()
  const scope = auth.scope ? interpolateVariables(auth.scope, variables).trim() : ''
  const audience = auth.audience ? interpolateVariables(auth.audience, variables).trim() : ''

  if (auth.grantType === 'authorization_code_pkce') {
    if (auth.tokenSecretId) {
      return { prefix, token: getSecret(auth.tokenSecretId, runtime) }
    }
    throw new Error('OAuth 2.0 PKCE requires an interactive browser sign-in in the Perseid desktop app or a fallback token secret.')
  }

  if (!tokenUrl || !clientId) {
    throw new Error('OAuth 2.0 Client Credentials requires Token URL and Client ID.')
  }

  const cacheKey = `${auth.grantType}|${tokenUrl}|${clientId}|${scope}|${audience}`
  const cached = nodeOAuth2Cache.get(cacheKey)
  if (cached && (!cached.expiresAtMs || Date.now() + 30_000 < cached.expiresAtMs)) {
    return { prefix, token: cached.accessToken }
  }

  const clientSecret = auth.clientSecretId ? getSecret(auth.clientSecretId, runtime) : ''
  const form = new URLSearchParams()
  form.set('grant_type', 'client_credentials')
  if (scope) form.set('scope', scope)
  if (audience) form.set('audience', audience)

  const headers = new Headers({
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json'
  })
  if (auth.clientAuth === 'header') {
    headers.set('Authorization', `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`)
  } else {
    form.set('client_id', clientId)
    if (clientSecret) form.set('client_secret', clientSecret)
  }

  const normalizedUrl = normalizeHttpUrl(tokenUrl)
  const resp = await fetchRequest(normalizedUrl, {
    method: 'POST',
    headers,
    body: form.toString(),
    signal
  })
  const text = await resp.text()
  let parsed: Record<string, unknown> = {}
  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  } catch {
    // non-json error response
  }
  if (!resp.ok) {
    const desc = String(parsed.error_description ?? parsed.error ?? text.slice(0, 180))
    throw new Error(`OAuth 2.0 token endpoint returned HTTP ${resp.status}: ${desc}`)
  }
  const accessToken = typeof parsed.access_token === 'string' ? parsed.access_token : ''
  if (!accessToken) {
    throw new Error('OAuth 2.0 token response did not include access_token.')
  }
  const expiresIn = Number(parsed.expires_in)
  const expiresAtMs = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined
  nodeOAuth2Cache.set(cacheKey, { accessToken, expiresAtMs })
  return { prefix, token: accessToken }
}

function getSecret(id: string, runtime: RuntimeEnvironment): string {
  const value = runtime.secretsById.get(id)
  if (!value) throw new Error('The selected authentication secret is missing or empty.')
  return value
}

async function createBody(
  body: RequestBody,
  variables: ReadonlyMap<string, string>,
  headers: Headers
): Promise<BodyInit | undefined> {
  if (body.type === 'none') return undefined

  if (body.type === 'raw') {
    if (!headers.has('content-type')) {
      const contentType = body.format === 'json'
        ? 'application/json'
        : body.format === 'xml'
          ? 'application/xml'
          : 'text/plain'
      headers.set('Content-Type', `${contentType}; charset=utf-8`)
    }
    return interpolateVariables(body.content, variables)
  }

  if (body.type === 'graphql') {
    const resolvedQuery = interpolateVariables(body.query, variables)
    const resolvedVarsText = interpolateVariables(body.variables, variables).trim()
    let parsedVariables: unknown
    if (resolvedVarsText) {
      try {
        parsedVariables = JSON.parse(resolvedVarsText)
      } catch (err) {
        throw new Error(
          `GraphQL variables must be valid JSON: ${err instanceof Error ? err.message : 'parse error'}`
        )
      }
    }
    if (!headers.has('content-type')) {
      headers.set('Content-Type', 'application/json; charset=utf-8')
    }
    return JSON.stringify(
      parsedVariables !== undefined ? { query: resolvedQuery, variables: parsedVariables } : { query: resolvedQuery }
    )
  }

  if (body.type === 'urlencoded') {
    const form = new URLSearchParams()
    for (const field of body.fields) {
      if (field.enabled) {
        form.append(interpolateVariables(field.key, variables), interpolateVariables(field.value, variables))
      }
    }
    if (!headers.has('content-type')) {
      headers.set('Content-Type', 'application/x-www-form-urlencoded; charset=utf-8')
    }
    return form.toString()
  }

  const form = new FormData()
  for (const field of body.fields) {
    if (!field.enabled) continue
    const key = interpolateVariables(field.key, variables)
    if (field.type === 'text') {
      form.append(key, interpolateVariables(field.value, variables))
    } else {
      const filePath = interpolateVariables(field.filePath, variables)
      const encoding = field.encoding ?? 'file'
      if (encoding === 'base64' || encoding === 'dataUrl') {
        const encoded = await readFileEncoded(filePath, encoding)
        form.append(key, encoded.value)
      } else {
        const bytes = await readFile(filePath)
        const mimeType = detectMimeType(filePath)
        form.append(key, new Blob([new Uint8Array(bytes)], { type: mimeType }), basename(filePath))
      }
    }
  }
  // Fetch must add the multipart boundary itself.
  headers.delete('content-type')
  return form
}

function buildImageDataUrl(contentType: string | null, bytes: Uint8Array, truncated: boolean): string | undefined {
  if (truncated || bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_PREVIEW_BYTES) return undefined
  const mime = (contentType ?? '').split(';')[0].trim().toLowerCase()
  if (!mime.startsWith('image/')) return undefined
  return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
}

async function readResponse(response: Response): Promise<{
  text: string
  dataUrl?: string
  sizeBytes: number
  truncated: boolean
}> {
  if (!response.body) return { text: '', sizeBytes: 0, truncated: false }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let readBytes = 0
  let truncated = false

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = MAX_RESPONSE_BYTES - readBytes
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining))
          readBytes += remaining
        }
        truncated = true
        await reader.cancel()
        break
      }
      chunks.push(value)
      readBytes += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }

  const bytes = new Uint8Array(readBytes)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }

  const declaredSize = Number(response.headers.get('content-length'))
  const contentType = response.headers.get('content-type')
  const dataUrl = buildImageDataUrl(contentType, bytes, truncated)
  return {
    text: dataUrl && !contentType?.toLowerCase().includes('svg') ? `[Binary image: ${contentType ?? 'image'}]` : new TextDecoder().decode(bytes),
    ...(dataUrl ? { dataUrl } : {}),
    sizeBytes: Number.isFinite(declaredSize) && declaredSize >= 0 ? declaredSize : readBytes,
    truncated
  }
}

async function serializeBodyForNode(body: BodyInit | undefined, headers: Headers): Promise<Buffer | undefined> {
  if (body === undefined) return undefined
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (body instanceof FormData) {
    const tempResponse = new Response(body)
    const ct = tempResponse.headers.get('content-type')
    if (ct) headers.set('Content-Type', ct)
    return Buffer.from(await tempResponse.arrayBuffer())
  }
  const tempResponse = new Response(body)
  return Buffer.from(await tempResponse.arrayBuffer())
}

interface NodeTransportResult {
  status: number
  headers: Record<string, string>
  setCookies: string[]
  text: string
  dataUrl?: string
  sizeBytes: number
  truncated: boolean
}

async function executeWithNodeTransport(params: {
  url: URL
  method: string
  headers: Headers
  body: BodyInit | undefined
  signal: AbortSignal
  allowInsecureTls: boolean
  proxyUrl?: string
  redirectsRemaining?: number
}): Promise<NodeTransportResult> {
  const redirectsRemaining = params.redirectsRemaining ?? 8
  const rawBody = await serializeBodyForNode(params.body, params.headers)

  const headerMap: Record<string, string> = {}
  params.headers.forEach((value, key) => {
    headerMap[key] = value
  })
  if (rawBody && !params.headers.has('content-length')) {
    headerMap['content-length'] = String(rawBody.byteLength)
  }

  let targetUrl = params.url
  let useProxy = false
  if (params.proxyUrl?.trim()) {
    const parsedProxy = new URL(normalizeHttpUrl(params.proxyUrl.trim()))
    if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
      throw new Error('Proxy URL must use http:// or https://.')
    }
    targetUrl = parsedProxy
    useProxy = true
    headerMap['host'] = params.url.host
  }

  const isHttps = targetUrl.protocol === 'https:'
  const requestModule = isHttps ? https : http

  return await new Promise<NodeTransportResult>((resolve, reject) => {
    const req = requestModule.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        path: useProxy ? params.url.href : `${params.url.pathname}${params.url.search}`,
        method: params.method,
        headers: headerMap,
        ...(isHttps ? { rejectUnauthorized: !params.allowInsecureTls } : {})
      },
      (res) => {
        const status = res.statusCode ?? 0
        const location = res.headers.location
        if (location && [301, 302, 303, 307, 308].includes(status) && redirectsRemaining > 0) {
          res.resume()
          const nextUrl = new URL(location, params.url)
          const nextMethod = status === 303 ? 'GET' : params.method
          const nextBody = status === 303 ? undefined : params.body
          void executeWithNodeTransport({
            ...params,
            url: nextUrl,
            method: nextMethod,
            body: nextBody,
            redirectsRemaining: redirectsRemaining - 1
          }).then(resolve, reject)
          return
        }

        const chunks: Buffer[] = []
        let readBytes = 0
        let truncated = false

        res.on('data', (chunk: Buffer) => {
          const remaining = MAX_RESPONSE_BYTES - readBytes
          if (chunk.byteLength > remaining) {
            if (remaining > 0) {
              chunks.push(chunk.subarray(0, remaining))
              readBytes += remaining
            }
            truncated = true
            res.destroy()
            return
          }
          chunks.push(chunk)
          readBytes += chunk.byteLength
        })

        const finish = () => {
          const bytes = Buffer.concat(chunks, readBytes)
          const flatHeaders: Record<string, string> = {}
          const setCookies: string[] = []
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue
            if (k.toLowerCase() === 'set-cookie') {
              if (Array.isArray(v)) setCookies.push(...v)
              else setCookies.push(v)
            }
            flatHeaders[k] = Array.isArray(v) ? v.join(', ') : v
          }
          const declaredSize = Number(flatHeaders['content-length'])
          const contentType = flatHeaders['content-type'] ?? null
          const dataUrl = buildImageDataUrl(contentType, bytes, truncated)
          resolve({
            status,
            headers: flatHeaders,
            setCookies,
            text: dataUrl && !contentType?.toLowerCase().includes('svg') ? `[Binary image: ${contentType ?? 'image'}]` : bytes.toString('utf8'),
            ...(dataUrl ? { dataUrl } : {}),
            sizeBytes: Number.isFinite(declaredSize) && declaredSize >= 0 ? declaredSize : readBytes,
            truncated
          })
        }

        res.on('end', finish)
        res.on('close', () => {
          if (truncated) finish()
        })
        res.on('error', (err) => {
          if (truncated) finish()
          else reject(err)
        })
      }
    )

    const onAbort = () => {
      req.destroy(new Error('Request aborted'))
    }
    params.signal.addEventListener('abort', onAbort, { once: true })
    req.on('close', () => params.signal.removeEventListener('abort', onAbort))
    req.on('error', reject)

    if (rawBody) req.write(rawBody)
    req.end()
  })
}

export async function executeHttpRequest(
  request: RequestDefinition,
  runtime: RuntimeEnvironment,
  signal?: AbortSignal,
  fetchRequest: typeof fetch = fetch
): Promise<HttpExecutionResult> {
  const started = performance.now()
  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, request.timeoutMs)
  const cancel = () => controller.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  if (signal?.aborted) cancel()

  let responseSummary: ResponseSummary
  let cancelled = false
  let finalResolvedUrl: string | undefined
  const redactionValues = new Set<string>()
  try {
    let effectiveRequest = request
    let effectiveVariables: ReadonlyMap<string, string> = runtime.variables
    const enabledFileBindings = (request.files ?? []).filter((entry) => entry.enabled && entry.filePath.trim())
    if (enabledFileBindings.length > 0) {
      const derivedVariables = new Map(runtime.variables)
      const bodyOverrides: BodyFieldOverride[] = []
      for (const binding of enabledFileBindings) {
        const resolvedPath = interpolateVariables(binding.filePath.trim(), derivedVariables)
        const encoded = await readFileEncoded(resolvedPath, binding.encoding)
        const varName = binding.variable.trim()
        if (varName) {
          derivedVariables.set(varName, encoded.value)
          derivedVariables.set(`${varName}_name`, encoded.fileName)
          derivedVariables.set(`${varName}_mime`, encoded.mimeType)
        }
        const bodyField = binding.bodyField?.trim()
        if (bodyField) {
          bodyOverrides.push({ field: bodyField, value: encoded.value, kind: 'text' })
        }
      }
      effectiveVariables = derivedVariables
      if (bodyOverrides.length > 0) {
        effectiveRequest = applyBodyFieldOverrides(effectiveRequest, bodyOverrides)
      }
    }

    const resolvedUrl = interpolateVariables(effectiveRequest.url, effectiveVariables)
    const url = new URL(normalizeHttpUrl(resolvedUrl))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('Only HTTP and HTTPS request URLs are supported.')
    }
    if (url.username || url.password) {
      throw new Error('Configure credentials in the Auth tab instead of embedding them in the URL.')
    }

    for (const parameter of effectiveRequest.query) {
      if (parameter.enabled) {
        url.searchParams.append(
          interpolateVariables(parameter.key, effectiveVariables),
          interpolateVariables(parameter.value, effectiveVariables)
        )
      }
    }

    const headers = new Headers()
    for (const header of effectiveRequest.headers) {
      if (header.enabled) {
        headers.append(
          interpolateVariables(header.key, effectiveVariables),
          interpolateVariables(header.value, effectiveVariables)
        )
      }
    }

    if (runtime.cookieJar) {
      const jarCookies = runtime.cookieJar.getCookieHeader(url)
      if (jarCookies) {
        const existingCookie = headers.get('cookie')
        headers.set('Cookie', existingCookie ? `${existingCookie}; ${jarCookies}` : jarCookies)
      }
    }

    if (effectiveRequest.auth.type === 'basic') {
      const username = interpolateVariables(effectiveRequest.auth.username, effectiveVariables)
      const password = getSecret(effectiveRequest.auth.passwordSecretId, runtime)
      const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`
      headers.set('Authorization', authorization)
      redactionValues.add(authorization)
    } else if (effectiveRequest.auth.type === 'bearer') {
      const authorization = `Bearer ${getSecret(effectiveRequest.auth.tokenSecretId, runtime)}`
      headers.set('Authorization', authorization)
      redactionValues.add(authorization)
    } else if (effectiveRequest.auth.type === 'apiKey') {
      const key = interpolateVariables(effectiveRequest.auth.key, effectiveVariables)
      const value = getSecret(effectiveRequest.auth.valueSecretId, runtime)
      redactionValues.add(value)
      if (effectiveRequest.auth.placement === 'header') headers.set(key, value)
      else url.searchParams.append(key, value)
    } else if (effectiveRequest.auth.type === 'oauth2') {
      const resolved = await resolveNodeOAuth2Token(
        effectiveRequest.auth,
        effectiveVariables,
        runtime,
        controller.signal,
        fetchRequest
      )
      redactionValues.add(resolved.token)
      const authorization = `${resolved.prefix} ${resolved.token}`
      headers.set('Authorization', authorization)
      redactionValues.add(authorization)
    }

    finalResolvedUrl = url.toString()

    if ((effectiveRequest.method === 'GET' || effectiveRequest.method === 'HEAD') && effectiveRequest.body.type !== 'none') {
      throw new Error(`${effectiveRequest.method} requests cannot include a body.`)
    }

    const body = await createBody(effectiveRequest.body, effectiveVariables, headers)
    if (controller.signal.aborted) throw new Error('Request was aborted before it could be sent.')

    const needsNodeTransport =
      fetchRequest === fetch &&
      (Boolean(runtime.allowInsecureTls && url.protocol === 'https:') || Boolean(runtime.proxyUrl?.trim()))

    if (needsNodeTransport) {
      const result = await executeWithNodeTransport({
        url,
        method: request.method,
        headers,
        body,
        signal: controller.signal,
        allowInsecureTls: Boolean(runtime.allowInsecureTls),
        proxyUrl: runtime.proxyUrl
      })
      if (runtime.cookieJar && result.setCookies.length > 0) {
        runtime.cookieJar.captureSetCookieHeaders(url, result.setCookies)
      }
      responseSummary = {
        status: result.status,
        headers: result.headers,
        bodyPreview: result.text,
        ...(result.dataUrl ? { bodyDataUrl: result.dataUrl } : {}),
        sizeBytes: result.sizeBytes,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        truncated: result.truncated
      }
    } else {
      const response = await fetchRequest(url, {
        method: request.method,
        headers,
        body,
        signal: controller.signal,
        redirect: 'follow'
      })
      if (runtime.cookieJar) {
        runtime.cookieJar.captureFromFetchHeaders(url, response.headers)
      }
      const responseBody = await readResponse(response)
      responseSummary = {
        status: response.status,
        headers: Object.fromEntries(response.headers.entries()),
        bodyPreview: responseBody.text,
        ...(responseBody.dataUrl ? { bodyDataUrl: responseBody.dataUrl } : {}),
        sizeBytes: responseBody.sizeBytes,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        truncated: responseBody.truncated
      }
    }
  } catch (error) {
    cancelled = Boolean(signal?.aborted && !timedOut)
    responseSummary = {
      headers: {},
      bodyPreview: '',
      sizeBytes: 0,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      error: timedOut
        ? `Request timed out after ${request.timeoutMs} ms.`
        : cancelled
          ? 'Request cancelled.'
          : error instanceof Error
            ? error.message
            : 'Request failed.'
    }
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', cancel)
  }

  return {
    response: responseSummary,
    cancelled,
    redactionValues: [...redactionValues],
    ...(finalResolvedUrl ? { resolvedUrl: finalResolvedUrl } : {})
  }
}
