export const HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS'
] as const

export type HttpMethod = (typeof HTTP_METHODS)[number]
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export interface KeyValue {
  id: string
  key: string
  value: string
  enabled: boolean
}

export type FileEncodingMode = 'file' | 'base64' | 'dataUrl'

export type MultipartField =
  | ({ type: 'text' } & KeyValue)
  | { type: 'file'; id: string; key: string; filePath: string; encoding?: FileEncodingMode; enabled: boolean }

export interface RequestFileBinding {
  id: string
  enabled: boolean
  filePath: string
  encoding: 'base64' | 'dataUrl'
  variable: string
  bodyField?: string
}

export type RequestBody =
  | { type: 'none' }
  | { type: 'raw'; format: 'json' | 'text' | 'xml'; content: string }
  | { type: 'graphql'; query: string; variables: string }
  | { type: 'urlencoded'; fields: KeyValue[] }
  | { type: 'multipart'; fields: MultipartField[] }

export type OAuth2GrantType = 'client_credentials' | 'authorization_code_pkce'

export type AuthConfig =
  | { type: 'none' }
  | { type: 'inherit' }
  | { type: 'basic'; username: string; passwordSecretId: string }
  | { type: 'bearer'; tokenSecretId: string }
  | { type: 'apiKey'; key: string; placement: 'header' | 'query'; valueSecretId: string }
  | {
      type: 'oauth2'
      grantType: OAuth2GrantType
      tokenUrl: string
      authUrl?: string
      redirectUri?: string
      clientId: string
      clientSecretId?: string
      scope?: string
      audience?: string
      headerPrefix?: string
      clientAuth?: 'body' | 'header'
      tokenSecretId?: string
    }

export interface ResponseExample {
  id: string
  name: string
  status: number
  headers: Record<string, string>
  body: string
  createdAt: string
}

export interface RequestScripts {
  preRequest?: string
  postResponse?: string
}

export interface RequestDefinition {
  id: string
  name: string
  description?: string
  method: HttpMethod
  url: string
  query: KeyValue[]
  headers: KeyValue[]
  auth: AuthConfig
  body: RequestBody
  files?: RequestFileBinding[]
  scripts?: RequestScripts
  examples?: ResponseExample[]
  timeoutMs: number
}

export interface ResponseSummary {
  status?: number
  headers: Record<string, string>
  bodyPreview: string
  bodyDataUrl?: string
  sizeBytes: number
  durationMs: number
  truncated?: boolean
  error?: string
}

export interface CookieEntry {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
  expiresAt?: string
}

export interface CollectionFolder {
  id: string
  name: string
  auth?: AuthConfig
  headers?: KeyValue[]
  folders: CollectionFolder[]
  requests: RequestDefinition[]
}

export interface Collection {
  id: string
  name: string
  description?: string
  auth?: AuthConfig
  headers?: KeyValue[]
  folders: CollectionFolder[]
  requests: RequestDefinition[]
}

export interface EnvironmentVariable {
  id: string
  key: string
  value: string
  enabled: boolean
  secret: boolean
  hasValue?: boolean
}

export interface Environment {
  id: string
  name: string
  variables: EnvironmentVariable[]
}

export interface HistoryEntry {
  id: string
  request: RequestDefinition
  response?: ResponseSummary
  startedAt: string
}

export interface WorkspaceSettings {
  activeEnvironmentId: string | null
  requestTimeoutMs: number
  historyLimit: number
  reportRetention: number
  autoSave?: boolean
  enableCookieJar?: boolean
  allowInsecureTls?: boolean
  proxyUrl?: string
}
