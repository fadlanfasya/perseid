import { randomUUID } from 'node:crypto'
import type {
  AuthConfig,
  Collection,
  CollectionFolder,
  Environment,
  HttpMethod,
  KeyValue,
  MultipartField,
  RequestBody,
  RequestDefinition
} from '../shared/domain'
import { HTTP_METHODS } from '../shared/domain'
import type { WorkspaceData } from '../shared/storage'
import type { Assertion, Extraction, SequenceDefinition, SequenceStep } from '../shared/testing'
import { CookieJar } from '../main/cookie-jar'
import type { RuntimeEnvironment } from '../main/http-engine'
import type { SecretCipher } from '../main/secrets'
import { WorkspaceStore } from '../main/workspace-store'

export class HeadlessSecretCipher implements SecretCipher {
  encrypt(_value: string): string {
    throw new Error(
      'Cannot encrypt OS-backed secrets from the standalone MCP server. Set secret values in the Perseid desktop app or supply runtime overrides via PERSEID_VAR_<KEY> environment variables.'
    )
  }

  decrypt(_value: string): string {
    throw new Error(
      'Cannot decrypt OS-backed secrets from the standalone MCP server. Supply secret values at runtime via PERSEID_VAR_<KEY> environment variables or tool "variables" overrides.'
    )
  }
}

export function createHeadlessWorkspaceStore(workspacePath: string): WorkspaceStore {
  return new WorkspaceStore(workspacePath, new HeadlessSecretCipher())
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export interface FlattenedRequestSummary {
  id: string
  name: string
  method: HttpMethod
  url: string
  collectionId: string
  collectionName: string
  folderPath: string[]
  description?: string
}

export interface LocatedRequest {
  collection: Collection
  folderPath: string[]
  parent: Collection | CollectionFolder
  request: RequestDefinition
}

function collectFolderRequests(
  collection: Collection,
  folder: CollectionFolder,
  trail: string[],
  out: FlattenedRequestSummary[]
): void {
  const nextTrail = [...trail, folder.name]
  for (const request of folder.requests) {
    out.push({
      id: request.id,
      name: request.name,
      method: request.method,
      url: request.url,
      collectionId: collection.id,
      collectionName: collection.name,
      folderPath: nextTrail,
      ...(request.description ? { description: request.description } : {})
    })
  }
  for (const child of folder.folders) {
    collectFolderRequests(collection, child, nextTrail, out)
  }
}

export function flattenRequests(collections: Collection[]): FlattenedRequestSummary[] {
  const out: FlattenedRequestSummary[] = []
  for (const collection of collections) {
    for (const request of collection.requests) {
      out.push({
        id: request.id,
        name: request.name,
        method: request.method,
        url: request.url,
        collectionId: collection.id,
        collectionName: collection.name,
        folderPath: [],
        ...(request.description ? { description: request.description } : {})
      })
    }
    for (const folder of collection.folders) {
      collectFolderRequests(collection, folder, [], out)
    }
  }
  return out
}

function collectLocationsInContainer(
  collection: Collection,
  container: Collection | CollectionFolder,
  folderPath: string[],
  out: LocatedRequest[]
): void {
  for (const request of container.requests) {
    out.push({ collection, folderPath, parent: container, request })
  }
  for (const folder of container.folders) {
    collectLocationsInContainer(collection, folder, [...folderPath, folder.name], out)
  }
}

export function findRequestLocation(collections: Collection[], idOrName: string): LocatedRequest {
  const trimmed = idOrName.trim()
  if (!trimmed) {
    throw new Error('A request ID or name is required.')
  }

  const all: LocatedRequest[] = []
  for (const collection of collections) {
    collectLocationsInContainer(collection, collection, [], all)
  }

  const exactId = all.find((entry) => entry.request.id === trimmed)
  if (exactId) return exactId

  const lower = trimmed.toLowerCase()
  const byName = all.filter((entry) => entry.request.name.toLowerCase() === lower)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) {
    const choices = byName
      .map((entry) => `${entry.request.id} (${entry.collection.name}${entry.folderPath.length ? `/${entry.folderPath.join('/')}` : ''})`)
      .join(', ')
    throw new Error(`Multiple requests match name "${trimmed}". Specify one of these IDs: ${choices}`)
  }

  throw new Error(`Request "${trimmed}" was not found in the workspace.`)
}

export function findCollection(collections: Collection[], idOrName: string): Collection | undefined {
  const trimmed = idOrName.trim()
  if (!trimmed) return undefined
  const exact = collections.find((entry) => entry.id === trimmed)
  if (exact) return exact
  const lower = trimmed.toLowerCase()
  return collections.find((entry) => entry.name.toLowerCase() === lower)
}

export function ensureFolderPath(collection: Collection, folderPath?: string): Collection | CollectionFolder {
  if (!folderPath || !folderPath.trim()) return collection
  const segments = folderPath
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
  let current: Collection | CollectionFolder = collection
  for (const segment of segments) {
    let next = current.folders.find((folder) => folder.id === segment || folder.name.toLowerCase() === segment.toLowerCase())
    if (!next) {
      next = {
        id: randomUUID(),
        name: segment,
        folders: [],
        requests: []
      }
      current.folders.push(next)
    }
    current = next
  }
  return current
}

export function findEnvironment(environments: Environment[], idOrName: string): Environment | undefined {
  const trimmed = idOrName.trim()
  if (!trimmed) return undefined
  const exact = environments.find((entry) => entry.id === trimmed)
  if (exact) return exact
  const lower = trimmed.toLowerCase()
  return environments.find((entry) => entry.name.toLowerCase() === lower)
}

export function findSequence(sequences: SequenceDefinition[], idOrName: string): SequenceDefinition | undefined {
  const trimmed = idOrName.trim()
  if (!trimmed) return undefined
  const exact = sequences.find((entry) => entry.id === trimmed)
  if (exact) return exact
  const lower = trimmed.toLowerCase()
  return sequences.find((entry) => entry.name.toLowerCase() === lower)
}

export interface HeadlessRuntimeOptions {
  environmentIdOrName?: string
  defaultEnvironment?: string
  variables?: Record<string, string>
  env?: NodeJS.ProcessEnv
  cookieJar?: CookieJar
  allowInsecureTls?: boolean
  proxyUrl?: string
}

export interface ResolvedHeadlessRuntime {
  environment?: Environment
  runtime: RuntimeEnvironment
  missingSecrets: string[]
}

export function buildHeadlessRuntime(
  workspace: WorkspaceData,
  options: HeadlessRuntimeOptions = {}
): ResolvedHeadlessRuntime {
  const envMap = options.env ?? process.env
  const requestedEnv = options.environmentIdOrName ?? options.defaultEnvironment
  let environment: Environment | undefined

  if (requestedEnv) {
    environment = findEnvironment(workspace.environments, requestedEnv)
    if (!environment) {
      throw new Error(`Environment "${requestedEnv}" was not found in the workspace.`)
    }
  } else if (workspace.settings.activeEnvironmentId) {
    environment = workspace.environments.find((entry) => entry.id === workspace.settings.activeEnvironmentId)
  }

  const variables = new Map<string, string>()
  const secretsById = new Map<string, string>()
  const secretKeys = new Set<string>()
  const secretValues = new Set<string>()
  const missingSecrets: string[] = []
  const overrides = options.variables ?? {}

  if (environment) {
    for (const variable of environment.variables) {
      const key = variable.key.trim()
      if (variable.secret && key) secretKeys.add(key)
      if (!variable.enabled || !key) continue

      if (variable.secret) {
        const override = Object.hasOwn(overrides, key) ? overrides[key] : envMap[`PERSEID_VAR_${key}`]
        if (override !== undefined) {
          variables.set(key, override)
          secretsById.set(variable.id, override)
          if (override) secretValues.add(override)
        } else {
          missingSecrets.push(key)
        }
      } else {
        variables.set(key, variable.value)
      }
    }
  }

  // Also check PERSEID_VAR_* for any ad-hoc secret overrides matching secret variables in other envs or keys.
  for (const [envKey, envValue] of Object.entries(envMap)) {
    if (!envKey.startsWith('PERSEID_VAR_') || envValue === undefined) continue
    const varKey = envKey.slice('PERSEID_VAR_'.length)
    if (!varKey) continue
    if (!variables.has(varKey)) {
      variables.set(varKey, envValue)
    }
    if (secretKeys.has(varKey) && envValue) {
      secretValues.add(envValue)
    }
  }

  for (const [key, value] of Object.entries(overrides)) {
    variables.set(key, value)
    if (secretKeys.has(key) && value) {
      secretValues.add(value)
    }
  }

  const runtime: RuntimeEnvironment = {
    variables,
    secretsById,
    secretKeys,
    secretValues: [...secretValues],
    historyLimit: workspace.settings.historyLimit,
    cookieJar:
      options.cookieJar ??
      (workspace.settings.enableCookieJar === false ? undefined : new CookieJar()),
    allowInsecureTls: options.allowInsecureTls ?? workspace.settings.allowInsecureTls === true,
    proxyUrl: options.proxyUrl ?? (workspace.settings.proxyUrl?.trim() || undefined)
  }

  return { environment, runtime, missingSecrets }
}

export function normalizeHttpMethod(raw: unknown, fallback: HttpMethod = 'GET'): HttpMethod {
  if (raw === undefined) return fallback
  if (typeof raw !== 'string') {
    throw new Error('HTTP method must be a string.')
  }
  const upper = raw.trim().toUpperCase()
  if ((HTTP_METHODS as readonly string[]).includes(upper)) {
    return upper as HttpMethod
  }
  throw new Error(`Unsupported HTTP method "${raw}". Supported: ${HTTP_METHODS.join(', ')}.`)
}

export function normalizeKeyValues(input: unknown, fieldName: string): KeyValue[] {
  if (input === undefined) return []
  if (Array.isArray(input)) {
    return input.map((entry, index) => {
      if (!isRecord(entry) || typeof entry.key !== 'string') {
        throw new Error(`${fieldName}[${index}] must be an object with a string "key".`)
      }
      return {
        id: typeof entry.id === 'string' && entry.id.trim() ? entry.id : randomUUID(),
        key: entry.key,
        value: entry.value === undefined ? '' : String(entry.value),
        enabled: entry.enabled !== false
      }
    })
  }
  if (isRecord(input)) {
    return Object.entries(input).map(([key, value]) => ({
      id: randomUUID(),
      key,
      value: value === undefined || value === null ? '' : String(value),
      enabled: true
    }))
  }
  throw new Error(`${fieldName} must be an object map or an array of { key, value, enabled? } entries.`)
}

export function normalizeAuth(input: unknown, environment?: Environment): AuthConfig {
  if (input === undefined) return { type: 'none' }
  if (!isRecord(input) || typeof input.type !== 'string') {
    throw new Error('auth must be an object with a string "type" (none, inherit, basic, bearer, apiKey).')
  }

  const resolveSecretRef = (rawRef: unknown, field: string): string => {
    if (typeof rawRef !== 'string') {
      throw new Error(`auth.${field} must be a string (secret variable ID or key).`)
    }
    const trimmed = rawRef.trim()
    if (!trimmed || !environment) return trimmed
    const byId = environment.variables.find((entry) => entry.id === trimmed)
    if (byId) return byId.id
    const byKey = environment.variables.find(
      (entry) => entry.secret && entry.key.toLowerCase() === trimmed.toLowerCase()
    )
    return byKey ? byKey.id : trimmed
  }

  switch (input.type) {
    case 'none':
      return { type: 'none' }
    case 'inherit':
      return { type: 'inherit' }
    case 'basic':
      return {
        type: 'basic',
        username: typeof input.username === 'string' ? input.username : '',
        passwordSecretId: resolveSecretRef(input.passwordSecretId ?? '', 'passwordSecretId')
      }
    case 'bearer':
      return {
        type: 'bearer',
        tokenSecretId: resolveSecretRef(input.tokenSecretId ?? '', 'tokenSecretId')
      }
    case 'apiKey': {
      const placement = input.placement === 'query' ? 'query' : 'header'
      return {
        type: 'apiKey',
        key: typeof input.key === 'string' && input.key.trim() ? input.key.trim() : 'X-API-Key',
        placement,
        valueSecretId: resolveSecretRef(input.valueSecretId ?? '', 'valueSecretId')
      }
    }
    default:
      throw new Error(`Unsupported auth.type "${input.type}". Supported: none, inherit, basic, bearer, apiKey.`)
  }
}

export function normalizeRequestBody(input: unknown): RequestBody {
  if (input === undefined || input === null) return { type: 'none' }
  if (typeof input === 'string') {
    const trimmed = input.trim()
    const isJson = (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))
    return { type: 'raw', format: isJson ? 'json' : 'text', content: input }
  }
  if (!isRecord(input)) {
    throw new Error('body must be a RequestBody object or string.')
  }
  if (typeof input.type !== 'string') {
    // Convenience: plain JSON object without a `type` discriminator -> serialize as raw JSON body.
    return { type: 'raw', format: 'json', content: JSON.stringify(input, null, 2) }
  }

  switch (input.type) {
    case 'none':
      return { type: 'none' }
    case 'raw': {
      const format = input.format === 'xml' || input.format === 'text' ? input.format : 'json'
      const content =
        typeof input.content === 'string'
          ? input.content
          : input.content === undefined
            ? ''
            : JSON.stringify(input.content, null, 2)
      return { type: 'raw', format, content }
    }
    case 'graphql': {
      const query = typeof input.query === 'string' ? input.query : ''
      const variables =
        typeof input.variables === 'string'
          ? input.variables
          : input.variables === undefined
            ? ''
            : JSON.stringify(input.variables, null, 2)
      return { type: 'graphql', query, variables }
    }
    case 'urlencoded':
      return { type: 'urlencoded', fields: normalizeKeyValues(input.fields, 'body.fields') }
    case 'multipart': {
      if (!Array.isArray(input.fields)) {
        throw new Error('body.fields must be an array for multipart bodies.')
      }
      const fields: MultipartField[] = input.fields.map((entry, index) => {
        if (!isRecord(entry) || typeof entry.key !== 'string') {
          throw new Error(`body.fields[${index}] must be an object with a string "key".`)
        }
        const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id : randomUUID()
        const enabled = entry.enabled !== false
        if (entry.type === 'file') {
          if (typeof entry.filePath !== 'string') {
            throw new Error(`body.fields[${index}].filePath must be a string.`)
          }
          return { type: 'file', id, key: entry.key, filePath: entry.filePath, enabled }
        }
        return {
          type: 'text',
          id,
          key: entry.key,
          value: entry.value === undefined ? '' : String(entry.value),
          enabled
        }
      })
      return { type: 'multipart', fields }
    }
    default:
      throw new Error(`Unsupported body.type "${input.type}". Supported: none, raw, graphql, urlencoded, multipart.`)
  }
}

export function normalizeTimeout(value: unknown, fallback: number): number {
  if (value === undefined) return Math.min(300_000, Math.max(1_000, Math.round(fallback)))
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('timeoutMs must be a finite number between 1000 and 300000.')
  }
  const rounded = Math.round(value)
  if (rounded < 1_000 || rounded > 300_000) {
    throw new Error('timeoutMs must be between 1000 and 300000.')
  }
  return rounded
}

export function normalizeSequenceSteps(rawSteps: unknown, collections: Collection[]): SequenceStep[] {
  if (!Array.isArray(rawSteps)) {
    throw new Error('steps must be an array.')
  }

  return rawSteps.map((raw, index) => {
    if (!isRecord(raw)) {
      throw new Error(`steps[${index}] must be an object.`)
    }
    const ref = typeof raw.requestId === 'string' ? raw.requestId : typeof raw.request === 'string' ? raw.request : ''
    if (!ref.trim()) {
      throw new Error(`steps[${index}] requires "requestId" (a saved request ID or name).`)
    }
    const located = findRequestLocation(collections, ref)

    const extractions: Extraction[] = Array.isArray(raw.extractions)
      ? raw.extractions.map((entry, extIndex) => {
          if (!isRecord(entry)) throw new Error(`steps[${index}].extractions[${extIndex}] must be an object.`)
          const source = entry.source === 'header' ? 'header' : entry.source === 'json' ? 'json' : null
          if (!source) throw new Error(`steps[${index}].extractions[${extIndex}].source must be "json" or "header".`)
          if (typeof entry.variable !== 'string' || !entry.variable.trim()) {
            throw new Error(`steps[${index}].extractions[${extIndex}].variable is required.`)
          }
          if (typeof entry.path !== 'string' || !entry.path.trim()) {
            throw new Error(`steps[${index}].extractions[${extIndex}].path is required.`)
          }
          return {
            id: typeof entry.id === 'string' && entry.id.trim() ? entry.id : randomUUID(),
            variable: entry.variable.trim(),
            path: entry.path.trim(),
            source,
            ...(typeof entry.secret === 'boolean' ? { secret: entry.secret } : {})
          }
        })
      : []

    const assertions: Assertion[] = Array.isArray(raw.assertions)
      ? raw.assertions.map((entry, assertIndex) => {
          if (!isRecord(entry)) throw new Error(`steps[${index}].assertions[${assertIndex}] must be an object.`)
          const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id : randomUUID()
          return { ...entry, id } as Assertion
        })
      : []

    const step: SequenceStep = {
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id : randomUUID(),
      requestId: located.request.id,
      ...(typeof raw.delayMs === 'number' ? { delayMs: Math.round(raw.delayMs) } : {}),
      ...(typeof raw.retryCount === 'number' ? { retryCount: Math.round(raw.retryCount) } : {}),
      ...(typeof raw.retryDelayMs === 'number' ? { retryDelayMs: Math.round(raw.retryDelayMs) } : {}),
      ...(typeof raw.continueOnFailure === 'boolean' ? { continueOnFailure: raw.continueOnFailure } : {}),
      extractions,
      assertions
    }
    return step
  })
}

export function countCollectionTree(collection: Collection): { folders: number; requests: number } {
  const walk = (folders: CollectionFolder[], requests: RequestDefinition[]): { folders: number; requests: number } => {
    let folderCount = folders.length
    let requestCount = requests.length
    for (const folder of folders) {
      const nested = walk(folder.folders, folder.requests)
      folderCount += nested.folders
      requestCount += nested.requests
    }
    return { folders: folderCount, requests: requestCount }
  }
  return walk(collection.folders, collection.requests)
}

export function sanitizeStringRecord(input: unknown, fieldName: string): Record<string, string> | undefined {
  if (input === undefined) return undefined
  if (!isRecord(input)) {
    throw new Error(`${fieldName} must be an object mapping variable names to strings.`)
  }
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(input)) {
    out[key] = value === undefined || value === null ? '' : String(value)
  }
  return out
}
