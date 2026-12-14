import { parse as parseYaml } from 'yaml'
import { isCurlCommand, parseCurlCommand, splitCurlCommands } from './curl'
import {
  HTTP_METHODS,
  type AuthConfig,
  type Collection,
  type CollectionFolder,
  type HttpMethod,
  type KeyValue,
  type MultipartField,
  type RequestBody,
  type RequestDefinition
} from './domain'

export type ImportFormat = 'postman' | 'openapi' | 'perseid' | 'curl'

export interface ImportCollectionOptions {
  defaultTimeoutMs?: number
  nameOverride?: string
}

export interface ImportCollectionResult {
  collections: Collection[]
  format: ImportFormat
  warnings: string[]
  requestCount: number
  folderCount: number
}

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function makeId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function clampTimeout(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(300_000, Math.max(1_000, Math.round(value)))
  }
  return Math.min(300_000, Math.max(1_000, Math.round(fallback)))
}

function normalizeMethod(raw: unknown, warnings: string[], label: string): HttpMethod {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : 'GET'
  if ((HTTP_METHODS as readonly string[]).includes(upper)) {
    return upper as HttpMethod
  }
  warnings.push(`Unsupported HTTP method "${String(raw)}" on "${label}"; defaulted to GET.`)
  return 'GET'
}

function asOptionalString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : undefined
  }
  if (isRecord(value) && typeof value.content === 'string') {
    const trimmed = value.content.trim()
    return trimmed ? trimmed : undefined
  }
  return undefined
}

function countTree(folders: CollectionFolder[], requests: RequestDefinition[]): { folders: number; requests: number } {
  let folderCount = folders.length
  let requestCount = requests.length
  for (const folder of folders) {
    const nested = countTree(folder.folders, folder.requests)
    folderCount += nested.folders
    requestCount += nested.requests
  }
  return { folders: folderCount, requests: requestCount }
}

// ============================================================================
// 1. Postman Collection v2.0 / v2.1 Parser
// ============================================================================

function isPostmanDocument(value: unknown): value is UnknownRecord {
  if (!isRecord(value)) return false
  const info = isRecord(value.info) ? value.info : null
  if (!info || !Array.isArray(value.item)) return false
  if (typeof info._postman_id === 'string') return true
  if (typeof info.schema === 'string' && info.schema.toLowerCase().includes('postman')) return true
  return typeof info.name === 'string'
}

function parsePostmanUrl(rawUrl: unknown): { url: string; query: KeyValue[] } {
  if (typeof rawUrl === 'string') {
    return { url: rawUrl.trim(), query: [] }
  }
  if (!isRecord(rawUrl)) {
    return { url: '', query: [] }
  }

  const query: KeyValue[] = []
  if (Array.isArray(rawUrl.query)) {
    for (const entry of rawUrl.query) {
      if (!isRecord(entry)) continue
      const key = typeof entry.key === 'string' ? entry.key : ''
      const value = typeof entry.value === 'string' ? entry.value : ''
      if (!key && !value) continue
      query.push({
        id: makeId(),
        key,
        value,
        enabled: entry.disabled !== true
      })
    }
  }

  let baseUrl = ''
  if (typeof rawUrl.raw === 'string' && rawUrl.raw.trim()) {
    baseUrl = rawUrl.raw.trim()
    if (query.length > 0) {
      const qIndex = baseUrl.indexOf('?')
      if (qIndex >= 0) baseUrl = baseUrl.slice(0, qIndex)
    }
  } else {
    const protocol = typeof rawUrl.protocol === 'string' && rawUrl.protocol ? `${rawUrl.protocol}://` : ''
    const host = Array.isArray(rawUrl.host)
      ? rawUrl.host.filter((part): part is string => typeof part === 'string').join('.')
      : typeof rawUrl.host === 'string'
        ? rawUrl.host
        : ''
    const port = typeof rawUrl.port === 'string' && rawUrl.port ? `:${rawUrl.port}` : ''
    const path = Array.isArray(rawUrl.path)
      ? `/${rawUrl.path.filter((part): part is string => typeof part === 'string').join('/')}`
      : typeof rawUrl.path === 'string' && rawUrl.path
        ? (rawUrl.path.startsWith('/') ? rawUrl.path : `/${rawUrl.path}`)
        : ''
    baseUrl = `${protocol}${host}${port}${path}`
  }

  return { url: baseUrl, query }
}

function parsePostmanHeaders(rawHeaders: unknown): KeyValue[] {
  if (!Array.isArray(rawHeaders)) return []
  const headers: KeyValue[] = []
  for (const entry of rawHeaders) {
    if (!isRecord(entry)) continue
    const key = typeof entry.key === 'string' ? entry.key : ''
    const value = typeof entry.value === 'string' ? entry.value : ''
    if (!key && !value) continue
    headers.push({
      id: makeId(),
      key,
      value,
      enabled: entry.disabled !== true
    })
  }
  return headers
}

function detectRawFormat(rawBody: UnknownRecord, headers: KeyValue[]): 'json' | 'text' | 'xml' {
  const options = isRecord(rawBody.options) ? rawBody.options : null
  const rawOptions = options && isRecord(options.raw) ? options.raw : null
  const language = typeof rawOptions?.language === 'string' ? rawOptions.language.toLowerCase() : ''
  if (language === 'json') return 'json'
  if (language === 'xml' || language === 'html') return 'xml'
  if (language === 'text') return 'text'

  const contentType = headers.find((header) => header.enabled && header.key.toLowerCase() === 'content-type')?.value.toLowerCase() ?? ''
  if (contentType.includes('json')) return 'json'
  if (contentType.includes('xml')) return 'xml'
  return 'text'
}

function parsePostmanBody(rawBody: unknown, headers: KeyValue[], warnings: string[], label: string): RequestBody {
  if (!isRecord(rawBody) || rawBody.disabled === true) return { type: 'none' }
  const mode = typeof rawBody.mode === 'string' ? rawBody.mode.toLowerCase() : ''

  if (mode === 'raw') {
    const content = typeof rawBody.raw === 'string' ? rawBody.raw : ''
    return { type: 'raw', format: detectRawFormat(rawBody, headers), content }
  }

  if (mode === 'urlencoded') {
    const list = Array.isArray(rawBody.urlencoded) ? rawBody.urlencoded : []
    const fields: KeyValue[] = []
    for (const entry of list) {
      if (!isRecord(entry)) continue
      fields.push({
        id: makeId(),
        key: typeof entry.key === 'string' ? entry.key : '',
        value: typeof entry.value === 'string' ? entry.value : '',
        enabled: entry.disabled !== true
      })
    }
    return { type: 'urlencoded', fields }
  }

  if (mode === 'formdata') {
    const list = Array.isArray(rawBody.formdata) ? rawBody.formdata : []
    const fields: MultipartField[] = []
    for (const entry of list) {
      if (!isRecord(entry)) continue
      const key = typeof entry.key === 'string' ? entry.key : ''
      const enabled = entry.disabled !== true
      if (entry.type === 'file') {
        const src = typeof entry.src === 'string'
          ? entry.src
          : Array.isArray(entry.src) && typeof entry.src[0] === 'string'
            ? entry.src[0]
            : ''
        fields.push({ type: 'file', id: makeId(), key, filePath: src, enabled })
      } else {
        fields.push({
          type: 'text',
          id: makeId(),
          key,
          value: typeof entry.value === 'string' ? entry.value : '',
          enabled
        })
      }
    }
    return { type: 'multipart', fields }
  }

  if (mode === 'graphql' && isRecord(rawBody.graphql)) {
    const payload = JSON.stringify({
      query: typeof rawBody.graphql.query === 'string' ? rawBody.graphql.query : '',
      variables: typeof rawBody.graphql.variables === 'string' ? rawBody.graphql.variables : ''
    }, null, 2)
    warnings.push(`Converted GraphQL body on "${label}" to raw JSON.`)
    return { type: 'raw', format: 'json', content: payload }
  }

  if (mode && mode !== 'none') {
    warnings.push(`Unsupported Postman body mode "${mode}" on "${label}"; imported without body.`)
  }
  return { type: 'none' }
}

function readPostmanAuthParam(list: unknown, key: string): string {
  if (Array.isArray(list)) {
    const entry = list.find((item) => isRecord(item) && item.key === key)
    if (isRecord(entry) && typeof entry.value === 'string') return entry.value
  }
  if (isRecord(list) && typeof list[key] === 'string') {
    return list[key] as string
  }
  return ''
}

function parsePostmanAuth(rawAuth: unknown, warnings: string[], label: string): AuthConfig {
  if (!isRecord(rawAuth) || typeof rawAuth.type !== 'string' || rawAuth.type === 'noauth') {
    return { type: 'none' }
  }

  if (rawAuth.type === 'bearer') {
    warnings.push(`"${label}" uses Bearer auth; select an encrypted secret in an Environment to authenticate.`)
    return { type: 'bearer', tokenSecretId: '' }
  }

  if (rawAuth.type === 'basic') {
    const username = readPostmanAuthParam(rawAuth.basic, 'username')
    warnings.push(`"${label}" uses Basic auth; link a password secret in an Environment (plaintext passwords are not imported).`)
    return { type: 'basic', username, passwordSecretId: '' }
  }

  if (rawAuth.type === 'apikey') {
    const key = readPostmanAuthParam(rawAuth.apikey, 'key') || 'X-API-Key'
    const placement = readPostmanAuthParam(rawAuth.apikey, 'in') === 'query' ? 'query' : 'header'
    warnings.push(`"${label}" uses API Key auth (${key}); link a secret in an Environment.`)
    return { type: 'apiKey', key, placement, valueSecretId: '' }
  }

  warnings.push(`Unsupported auth type "${rawAuth.type}" on "${label}"; defaulted to No Auth.`)
  return { type: 'none' }
}

function parsePostmanScripts(rawEvents: unknown): RequestDefinition['scripts'] | undefined {
  if (!Array.isArray(rawEvents)) return undefined
  let preRequest = ''
  let postResponse = ''
  for (const event of rawEvents) {
    if (!isRecord(event) || !isRecord(event.script)) continue
    const exec = event.script.exec
    const code = Array.isArray(exec)
      ? exec.filter((line): line is string => typeof line === 'string').join('\n').trim()
      : typeof exec === 'string'
        ? exec.trim()
        : ''
    if (!code) continue
    if (event.listen === 'prerequest') {
      preRequest = preRequest ? `${preRequest}\n${code}` : code
    } else if (event.listen === 'test') {
      postResponse = postResponse ? `${postResponse}\n${code}` : code
    }
  }
  if (!preRequest && !postResponse) return undefined
  return {
    ...(preRequest ? { preRequest } : {}),
    ...(postResponse ? { postResponse } : {})
  }
}

function parsePostmanItems(
  items: unknown[],
  defaultTimeoutMs: number,
  warnings: string[]
): { folders: CollectionFolder[]; requests: RequestDefinition[] } {
  const folders: CollectionFolder[] = []
  const requests: RequestDefinition[] = []

  for (const item of items) {
    if (!isRecord(item)) continue
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'Untitled'

    if (Array.isArray(item.item) && !item.request) {
      const nested = parsePostmanItems(item.item, defaultTimeoutMs, warnings)
      folders.push({
        id: makeId(),
        name,
        folders: nested.folders,
        requests: nested.requests
      })
      continue
    }

    if (item.request !== undefined) {
      const rawReq = typeof item.request === 'string'
        ? { method: 'GET', url: item.request }
        : isRecord(item.request)
          ? item.request
          : null
      if (!rawReq) continue

      const method = normalizeMethod(rawReq.method, warnings, name)
      const { url, query } = parsePostmanUrl(rawReq.url)
      const headers = parsePostmanHeaders(rawReq.header)
      const body = parsePostmanBody(rawReq.body, headers, warnings, name)
      const auth = parsePostmanAuth(rawReq.auth, warnings, name)
      const description = asOptionalString(rawReq.description) ?? asOptionalString(item.description)
      const scripts = parsePostmanScripts(item.event)

      requests.push({
        id: makeId(),
        name,
        ...(description ? { description } : {}),
        method,
        url,
        query,
        headers,
        auth,
        body,
        ...(scripts ? { scripts } : {}),
        timeoutMs: defaultTimeoutMs
      })
    }
  }

  return { folders, requests }
}

function importPostmanCollection(doc: UnknownRecord, options: ImportCollectionOptions): ImportCollectionResult {
  const warnings: string[] = []
  const defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, 30_000)
  const info = isRecord(doc.info) ? doc.info : {}
  const name = options.nameOverride?.trim() || (typeof info.name === 'string' && info.name.trim()) || 'Imported Postman Collection'
  const description = asOptionalString(info.description)
  const rawItems = Array.isArray(doc.item) ? doc.item : []

  if (Array.isArray(doc.event) && doc.event.length > 0) {
    warnings.push('Collection-level Postman scripts were skipped (request-level scripts are imported automatically).')
  }

  const { folders, requests } = parsePostmanItems(rawItems, defaultTimeoutMs, warnings)
  const collection: Collection = {
    id: makeId(),
    name,
    ...(description ? { description } : {}),
    folders,
    requests
  }
  const counts = countTree(folders, requests)

  return {
    collections: [collection],
    format: 'postman',
    warnings,
    requestCount: counts.requests,
    folderCount: counts.folders
  }
}

// ============================================================================
// 2. OpenAPI 3.x (JSON or YAML) Parser
// ============================================================================

function isOpenApiDocument(value: unknown): value is UnknownRecord {
  return (
    isRecord(value) &&
    typeof value.openapi === 'string' &&
    value.openapi.startsWith('3.') &&
    isRecord(value.paths)
  )
}

function resolveLocalRef(doc: UnknownRecord, value: unknown): unknown {
  if (!isRecord(value) || typeof value.$ref !== 'string') return value
  if (!value.$ref.startsWith('#/')) return value
  const segments = value.$ref.slice(2).split('/').map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'))
  let cursor: unknown = doc
  for (const segment of segments) {
    if (!isRecord(cursor) || !(segment in cursor)) return value
    cursor = cursor[segment]
  }
  return cursor
}

function resolveOpenApiServerUrl(doc: UnknownRecord): string {
  if (!Array.isArray(doc.servers) || doc.servers.length === 0) return ''
  const first = doc.servers[0]
  if (!isRecord(first) || typeof first.url !== 'string') return ''
  let serverUrl = first.url.trim().replace(/\/+$/, '')
  const variables = isRecord(first.variables) ? first.variables : null
  if (variables) {
    serverUrl = serverUrl.replace(/\{([^}]+)\}/g, (_, key: string) => {
      const variable = variables[key]
      if (isRecord(variable) && typeof variable.default === 'string') return variable.default
      return `{{${key}}}`
    })
  }
  return serverUrl
}

function sampleFromSchema(doc: UnknownRecord, schemaInput: unknown, depth = 0): unknown {
  if (depth > 4) return {}
  const schema = resolveLocalRef(doc, schemaInput)
  if (!isRecord(schema)) return ''
  if (schema.example !== undefined) return schema.example
  if (schema.default !== undefined) return schema.default

  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type
  if (type === 'object' || isRecord(schema.properties)) {
    const out: Record<string, unknown> = {}
    if (isRecord(schema.properties)) {
      for (const [propKey, propSchema] of Object.entries(schema.properties)) {
        out[propKey] = sampleFromSchema(doc, propSchema, depth + 1)
      }
    }
    return out
  }
  if (type === 'array') {
    return schema.items ? [sampleFromSchema(doc, schema.items, depth + 1)] : []
  }
  if (type === 'integer' || type === 'number') return 0
  if (type === 'boolean') return false
  return ''
}

function buildOpenApiBody(doc: UnknownRecord, requestBodyInput: unknown): RequestBody {
  const requestBody = resolveLocalRef(doc, requestBodyInput)
  if (!isRecord(requestBody) || !isRecord(requestBody.content)) return { type: 'none' }

  const entries = Object.entries(requestBody.content)
  if (entries.length === 0) return { type: 'none' }

  const jsonEntry = entries.find(([mime]) => mime.toLowerCase().includes('json'))
  const [mimeType, rawMedia] = jsonEntry ?? entries[0]
  const media = isRecord(rawMedia) ? rawMedia : {}
  const lowerMime = mimeType.toLowerCase()

  if (lowerMime.includes('application/x-www-form-urlencoded')) {
    const schema = resolveLocalRef(doc, media.schema)
    const fields: KeyValue[] = []
    if (isRecord(schema) && isRecord(schema.properties)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        const sample = sampleFromSchema(doc, propSchema)
        fields.push({ id: makeId(), key, value: typeof sample === 'string' ? sample : String(sample ?? ''), enabled: true })
      }
    }
    return { type: 'urlencoded', fields }
  }

  if (lowerMime.includes('multipart/form-data')) {
    const schema = resolveLocalRef(doc, media.schema)
    const fields: MultipartField[] = []
    if (isRecord(schema) && isRecord(schema.properties)) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        const resolved = resolveLocalRef(doc, propSchema)
        const isBinary = isRecord(resolved) && (resolved.format === 'binary' || resolved.format === 'byte')
        if (isBinary) {
          fields.push({ type: 'file', id: makeId(), key, filePath: '', enabled: true })
        } else {
          const sample = sampleFromSchema(doc, resolved)
          fields.push({ type: 'text', id: makeId(), key, value: typeof sample === 'string' ? sample : String(sample ?? ''), enabled: true })
        }
      }
    }
    return { type: 'multipart', fields }
  }

  let exampleValue = media.example
  if (exampleValue === undefined && isRecord(media.examples)) {
    const firstExample = Object.values(media.examples)[0]
    const resolvedExample = resolveLocalRef(doc, firstExample)
    if (isRecord(resolvedExample) && resolvedExample.value !== undefined) {
      exampleValue = resolvedExample.value
    }
  }

  if (lowerMime.includes('json')) {
    const value = exampleValue !== undefined ? exampleValue : sampleFromSchema(doc, media.schema)
    const content = typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)
    return { type: 'raw', format: 'json', content }
  }

  if (lowerMime.includes('xml')) {
    const content = typeof exampleValue === 'string' ? exampleValue : '<root />'
    return { type: 'raw', format: 'xml', content }
  }

  const content = typeof exampleValue === 'string' ? exampleValue : ''
  return { type: 'raw', format: 'text', content }
}

export function importOpenApiDocument(doc: UnknownRecord, options: ImportCollectionOptions = {}): ImportCollectionResult {
  const warnings: string[] = []
  const defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, 30_000)
  const info = isRecord(doc.info) ? doc.info : {}
  const name = options.nameOverride?.trim() || (typeof info.title === 'string' && info.title.trim()) || 'Imported OpenAPI Collection'
  const description = asOptionalString(info.description)
  const baseUrl = resolveOpenApiServerUrl(doc)
  const paths = isRecord(doc.paths) ? doc.paths : {}

  const foldersByTag = new Map<string, CollectionFolder>()
  const rootRequests: RequestDefinition[] = []

  for (const [pathTemplate, rawPathItem] of Object.entries(paths)) {
    const pathItem = resolveLocalRef(doc, rawPathItem)
    if (!isRecord(pathItem)) continue
    const pathParameters = Array.isArray(pathItem.parameters) ? pathItem.parameters : []

    for (const [methodKey, rawOperation] of Object.entries(pathItem)) {
      const upperMethod = methodKey.toUpperCase()
      if (!(HTTP_METHODS as readonly string[]).includes(upperMethod)) continue
      if (!isRecord(rawOperation)) continue

      const httpMethod = upperMethod as HttpMethod
      const cleanPath = pathTemplate.replace(/\{([^}]+)\}/g, '{{$1}}')
      const fullUrl = baseUrl
        ? `${baseUrl}${cleanPath.startsWith('/') ? cleanPath : `/${cleanPath}`}`
        : cleanPath

      const requestName =
        (typeof rawOperation.summary === 'string' && rawOperation.summary.trim()) ||
        (typeof rawOperation.operationId === 'string' && rawOperation.operationId.trim()) ||
        `${httpMethod} ${pathTemplate}`
      const requestDescription = asOptionalString(rawOperation.description)

      const query: KeyValue[] = []
      const headers: KeyValue[] = []
      const combinedParams = [
        ...pathParameters,
        ...(Array.isArray(rawOperation.parameters) ? rawOperation.parameters : [])
      ]
      for (const rawParam of combinedParams) {
        const param = resolveLocalRef(doc, rawParam)
        if (!isRecord(param) || typeof param.name !== 'string') continue
        const paramSchema = resolveLocalRef(doc, param.schema)
        const sample =
          param.example ??
          (isRecord(paramSchema) ? (paramSchema.example ?? paramSchema.default) : undefined) ??
          ''
        const value = typeof sample === 'string' ? sample : String(sample)
        if (param.in === 'query') {
          query.push({ id: makeId(), key: param.name, value, enabled: param.required === true })
        } else if (param.in === 'header') {
          headers.push({ id: makeId(), key: param.name, value, enabled: param.required === true })
        }
      }

      const body = buildOpenApiBody(doc, rawOperation.requestBody)
      const request: RequestDefinition = {
        id: makeId(),
        name: requestName,
        ...(requestDescription ? { description: requestDescription } : {}),
        method: httpMethod,
        url: fullUrl,
        query,
        headers,
        auth: { type: 'none' },
        body,
        timeoutMs: defaultTimeoutMs
      }

      const firstTag = Array.isArray(rawOperation.tags) && typeof rawOperation.tags[0] === 'string' && rawOperation.tags[0].trim()
        ? rawOperation.tags[0].trim()
        : null

      if (firstTag) {
        let folder = foldersByTag.get(firstTag)
        if (!folder) {
          folder = { id: makeId(), name: firstTag, folders: [], requests: [] }
          foldersByTag.set(firstTag, folder)
        }
        folder.requests.push(request)
      } else {
        rootRequests.push(request)
      }
    }
  }

  const folders = [...foldersByTag.values()]
  const collection: Collection = {
    id: makeId(),
    name,
    ...(description ? { description } : {}),
    folders,
    requests: rootRequests
  }
  const counts = countTree(folders, rootRequests)

  if (counts.requests === 0) {
    warnings.push('No HTTP operations were found under paths in this OpenAPI document.')
  }

  return {
    collections: [collection],
    format: 'openapi',
    warnings,
    requestCount: counts.requests,
    folderCount: counts.folders
  }
}

// ============================================================================
// 3. Perseid Native Collection / Workspace JSON Parser
// ============================================================================

function isPerseidCollectionLike(value: unknown): value is UnknownRecord {
  if (!isRecord(value)) return false
  return typeof value.name === 'string' && (Array.isArray(value.requests) || Array.isArray(value.folders))
}

function sanitizeKeyValues(raw: unknown): KeyValue[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((entry): entry is UnknownRecord => isRecord(entry))
    .map((entry) => ({
      id: makeId(),
      key: typeof entry.key === 'string' ? entry.key : '',
      value: typeof entry.value === 'string' ? entry.value : '',
      enabled: entry.enabled !== false
    }))
}

function sanitizePerseidBody(raw: unknown): RequestBody {
  if (!isRecord(raw) || typeof raw.type !== 'string') return { type: 'none' }
  if (raw.type === 'raw') {
    const format = raw.format === 'json' || raw.format === 'xml' || raw.format === 'text' ? raw.format : 'text'
    return { type: 'raw', format, content: typeof raw.content === 'string' ? raw.content : '' }
  }
  if (raw.type === 'urlencoded') {
    return { type: 'urlencoded', fields: sanitizeKeyValues(raw.fields) }
  }
  if (raw.type === 'multipart' && Array.isArray(raw.fields)) {
    const fields: MultipartField[] = []
    for (const field of raw.fields) {
      if (!isRecord(field)) continue
      const key = typeof field.key === 'string' ? field.key : ''
      const enabled = field.enabled !== false
      if (field.type === 'file') {
        fields.push({ type: 'file', id: makeId(), key, filePath: typeof field.filePath === 'string' ? field.filePath : '', enabled })
      } else {
        fields.push({ type: 'text', id: makeId(), key, value: typeof field.value === 'string' ? field.value : '', enabled })
      }
    }
    return { type: 'multipart', fields }
  }
  return { type: 'none' }
}

function sanitizePerseidAuth(raw: unknown): AuthConfig {
  if (!isRecord(raw) || typeof raw.type !== 'string') return { type: 'none' }
  if (raw.type === 'basic') {
    return {
      type: 'basic',
      username: typeof raw.username === 'string' ? raw.username : '',
      passwordSecretId: typeof raw.passwordSecretId === 'string' ? raw.passwordSecretId : ''
    }
  }
  if (raw.type === 'bearer') {
    return { type: 'bearer', tokenSecretId: typeof raw.tokenSecretId === 'string' ? raw.tokenSecretId : '' }
  }
  if (raw.type === 'apiKey') {
    return {
      type: 'apiKey',
      key: typeof raw.key === 'string' ? raw.key : 'X-API-Key',
      placement: raw.placement === 'query' ? 'query' : 'header',
      valueSecretId: typeof raw.valueSecretId === 'string' ? raw.valueSecretId : ''
    }
  }
  return { type: 'none' }
}

function sanitizePerseidScripts(raw: unknown): RequestDefinition['scripts'] | undefined {
  if (!isRecord(raw)) return undefined
  const preRequest = typeof raw.preRequest === 'string' && raw.preRequest.trim() ? raw.preRequest : undefined
  const postResponse = typeof raw.postResponse === 'string' && raw.postResponse.trim() ? raw.postResponse : undefined
  if (!preRequest && !postResponse) return undefined
  return {
    ...(preRequest ? { preRequest } : {}),
    ...(postResponse ? { postResponse } : {})
  }
}

function sanitizePerseidRequest(raw: UnknownRecord, defaultTimeoutMs: number, warnings: string[]): RequestDefinition {
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Untitled request'
  const description = asOptionalString(raw.description)
  const scripts = sanitizePerseidScripts(raw.scripts)
  return {
    id: makeId(),
    name,
    ...(description ? { description } : {}),
    method: normalizeMethod(raw.method, warnings, name),
    url: typeof raw.url === 'string' ? raw.url : '',
    query: sanitizeKeyValues(raw.query),
    headers: sanitizeKeyValues(raw.headers),
    auth: sanitizePerseidAuth(raw.auth),
    body: sanitizePerseidBody(raw.body),
    ...(scripts ? { scripts } : {}),
    timeoutMs: clampTimeout(raw.timeoutMs, defaultTimeoutMs)
  }
}

function sanitizePerseidFolder(raw: UnknownRecord, defaultTimeoutMs: number, warnings: string[]): CollectionFolder {
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'Folder'
  const folders = Array.isArray(raw.folders)
    ? raw.folders.filter(isRecord).map((nested) => sanitizePerseidFolder(nested, defaultTimeoutMs, warnings))
    : []
  const requests = Array.isArray(raw.requests)
    ? raw.requests.filter(isRecord).map((req) => sanitizePerseidRequest(req, defaultTimeoutMs, warnings))
    : []
  return { id: makeId(), name, folders, requests }
}

function importPerseidCollections(
  rawCollections: UnknownRecord[],
  options: ImportCollectionOptions
): ImportCollectionResult {
  const warnings: string[] = []
  const defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, 30_000)
  let totalRequests = 0
  let totalFolders = 0

  const collections: Collection[] = rawCollections.map((raw, index) => {
    const baseName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `Imported Collection ${index + 1}`
    const name = index === 0 && options.nameOverride?.trim() ? options.nameOverride.trim() : baseName
    const description = asOptionalString(raw.description)
    const folders = Array.isArray(raw.folders)
      ? raw.folders.filter(isRecord).map((folder) => sanitizePerseidFolder(folder, defaultTimeoutMs, warnings))
      : []
    const requests = Array.isArray(raw.requests)
      ? raw.requests.filter(isRecord).map((req) => sanitizePerseidRequest(req, defaultTimeoutMs, warnings))
      : []
    const counts = countTree(folders, requests)
    totalFolders += counts.folders
    totalRequests += counts.requests
    return {
      id: makeId(),
      name,
      ...(description ? { description } : {}),
      folders,
      requests
    }
  })

  return {
    collections,
    format: 'perseid',
    warnings,
    requestCount: totalRequests,
    folderCount: totalFolders
  }
}

// ============================================================================
// Unified Entry Point
// ============================================================================

export function parseStructuredText(content: string): unknown {
  const trimmed = content.trim()
  if (!trimmed) {
    throw new Error('Paste or choose a JSON or YAML file to import.')
  }

  try {
    return JSON.parse(trimmed)
  } catch {
    try {
      return parseYaml(trimmed)
    } catch (yamlError) {
      const detail = yamlError instanceof Error ? yamlError.message : 'Unable to parse input.'
      throw new Error(`Input is neither valid JSON nor valid YAML: ${detail}`)
    }
  }
}

function importCurlCommands(
  content: string,
  options: ImportCollectionOptions
): ImportCollectionResult {
  const defaultTimeoutMs = clampTimeout(options.defaultTimeoutMs, 30_000)
  const commands = splitCurlCommands(content)
  if (commands.length === 0) {
    throw new Error('No valid cURL commands found.')
  }

  const warnings: string[] = []
  const requests: RequestDefinition[] = []

  for (const command of commands) {
    const parsed = parseCurlCommand(command, { defaultTimeoutMs })
    requests.push(parsed.request)
    warnings.push(...parsed.warnings)
  }

  const collectionName =
    options.nameOverride?.trim() ||
    (requests.length === 1 ? `Imported cURL (${requests[0].name})` : 'Imported cURL Requests')

  const collection: Collection = {
    id: makeId(),
    name: collectionName,
    folders: [],
    requests
  }

  return {
    collections: [collection],
    format: 'curl',
    warnings,
    requestCount: requests.length,
    folderCount: 0
  }
}

export function importCollectionContent(
  content: string,
  options: ImportCollectionOptions = {}
): ImportCollectionResult {
  const trimmed = content.trim()
  if (trimmed && (isCurlCommand(trimmed) || splitCurlCommands(trimmed).length > 0)) {
    return importCurlCommands(trimmed, options)
  }

  const parsed = parseStructuredText(content)

  if (isPostmanDocument(parsed)) {
    return importPostmanCollection(parsed, options)
  }

  if (isOpenApiDocument(parsed)) {
    return importOpenApiDocument(parsed, options)
  }

  if (isRecord(parsed) && isPerseidCollectionLike(parsed.collection)) {
    return importPerseidCollections([parsed.collection], options)
  }

  if (isRecord(parsed) && Array.isArray(parsed.collections)) {
    const entries = parsed.collections.filter(isPerseidCollectionLike)
    if (entries.length > 0) {
      return importPerseidCollections(entries, options)
    }
  }

  if (isPerseidCollectionLike(parsed)) {
    return importPerseidCollections([parsed], options)
  }

  throw new Error(
    'Unrecognized collection format. Supported formats: Postman Collection v2.0/v2.1 (JSON), OpenAPI 3.x (JSON or YAML), Perseid collection JSON, or cURL commands.'
  )
}
