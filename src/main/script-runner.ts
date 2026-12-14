import vm from 'node:vm'
import type { RequestDefinition, ResponseSummary } from '../shared/domain'
import type { ScriptLogEntry, ScriptPhaseResult, ScriptVariableChange } from '../shared/ipc'
import { redactSecrets } from './secrets'

export interface EnvironmentMutation {
  action: 'set' | 'unset'
  key: string
  value?: string
  secret?: boolean
}

export interface ScriptRunOutput {
  result: ScriptPhaseResult
  mutations: EnvironmentMutation[]
  secretValues: string[]
}

const SCRIPT_TIMEOUT_MS = 2_000
const MAX_LOGS = 50
const MAX_PREVIEW_LEN = 120

function formatLogArg(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return Object.prototype.toString.call(value)
  }
}

function toStringValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function createResponseApi(response: ResponseSummary) {
  const lowerHeaders = new Map<string, string>()
  for (const [key, value] of Object.entries(response.headers)) {
    lowerHeaders.set(key.toLowerCase(), value)
  }

  let parsedJsonCache: { parsed: boolean; value?: unknown; error?: Error } = { parsed: false }

  return Object.freeze({
    code: response.status ?? 0,
    status: response.status ?? 0,
    responseTime: response.durationMs,
    sizeBytes: response.sizeBytes,
    error: response.error,
    text(): string {
      return response.bodyPreview
    },
    json(): unknown {
      if (!parsedJsonCache.parsed) {
        try {
          parsedJsonCache = { parsed: true, value: JSON.parse(response.bodyPreview) }
        } catch (err) {
          parsedJsonCache = {
            parsed: true,
            error: new Error(
              `Response body is not valid JSON: ${err instanceof Error ? err.message : 'parse error'}`
            )
          }
        }
      }
      if (parsedJsonCache.error) throw parsedJsonCache.error
      return structuredClone(parsedJsonCache.value)
    },
    headers: Object.freeze({
      get(name: string): string | undefined {
        if (typeof name !== 'string') return undefined
        return lowerHeaders.get(name.toLowerCase())
      },
      has(name: string): boolean {
        if (typeof name !== 'string') return false
        return lowerHeaders.has(name.toLowerCase())
      },
      toObject(): Record<string, string> {
        return { ...response.headers }
      }
    })
  })
}

export function runRequestScript(params: {
  phase: 'preRequest' | 'postResponse'
  code: string
  request: RequestDefinition
  response?: ResponseSummary
  variables: ReadonlyMap<string, string>
  secretKeys?: ReadonlySet<string>
  existingSecretValues?: Iterable<string>
  timeoutMs?: number
}): ScriptRunOutput {
  const started = performance.now()
  const workingVars = new Map(params.variables)
  const knownSecretKeys = new Set(params.secretKeys ?? [])
  const mutations = new Map<string, EnvironmentMutation>()
  const secretValues = new Set<string>(params.existingSecretValues ?? [])
  const rawLogs: ScriptLogEntry[] = []

  const setVariable = (rawKey: unknown, rawValue: unknown, options?: { secret?: boolean }) => {
    const key = typeof rawKey === 'string' ? rawKey.trim() : ''
    if (!key) {
      throw new Error('Environment variable key must be a non-empty string.')
    }
    const value = toStringValue(rawValue)
    const isSecret = options?.secret === true || (options?.secret !== false && knownSecretKeys.has(key))
    workingVars.set(key, value)
    if (isSecret) {
      knownSecretKeys.add(key)
      if (value) secretValues.add(value)
    }
    mutations.set(key, {
      action: 'set',
      key,
      value,
      ...(options?.secret !== undefined ? { secret: options.secret } : {})
    })
  }

  const unsetVariable = (rawKey: unknown) => {
    const key = typeof rawKey === 'string' ? rawKey.trim() : ''
    if (!key) return
    workingVars.delete(key)
    mutations.set(key, { action: 'unset', key })
  }

  const environmentApi = Object.freeze({
    get(key: unknown): string | undefined {
      return typeof key === 'string' ? workingVars.get(key.trim()) : undefined
    },
    has(key: unknown): boolean {
      return typeof key === 'string' ? workingVars.has(key.trim()) : false
    },
    set(key: unknown, value: unknown, options?: { secret?: boolean }): void {
      setVariable(key, value, options)
    },
    setSecret(key: unknown, value: unknown): void {
      setVariable(key, value, { secret: true })
    },
    unset(key: unknown): void {
      unsetVariable(key)
    }
  })

  const pushLog = (level: ScriptLogEntry['level'], args: unknown[]) => {
    if (rawLogs.length >= MAX_LOGS) return
    rawLogs.push({
      level,
      message: args.map(formatLogArg).join(' ')
    })
  }

  const requestApi = Object.freeze({
    name: params.request.name,
    method: params.request.method,
    url: params.request.url,
    headers: params.request.headers.map((h) => ({ key: h.key, value: h.value, enabled: h.enabled })),
    query: params.request.query.map((q) => ({ key: q.key, value: q.value, enabled: q.enabled }))
  })

  const pmApi = Object.freeze({
    environment: environmentApi,
    variables: environmentApi,
    request: requestApi,
    ...(params.response ? { response: createResponseApi(params.response) } : {})
  })

  const sandbox = {
    pm: pmApi,
    perseid: pmApi,
    forger: pmApi,
    env: environmentApi,
    console: Object.freeze({
      log: (...args: unknown[]) => pushLog('log', args),
      info: (...args: unknown[]) => pushLog('log', args),
      warn: (...args: unknown[]) => pushLog('warn', args),
      error: (...args: unknown[]) => pushLog('error', args)
    }),
    atob: (input: string) => Buffer.from(String(input), 'base64').toString('utf8'),
    btoa: (input: string) => Buffer.from(String(input), 'utf8').toString('base64')
  }

  let errorMessage: string | undefined
  try {
    const context = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false }
    })
    const script = new vm.Script(`(function() {\n${params.code}\n})();`, {
      filename: `${params.phase}.js`
    })
    script.runInContext(context, { timeout: params.timeoutMs ?? SCRIPT_TIMEOUT_MS })
  } catch (err) {
    if (err instanceof Error) {
      errorMessage = err.message
    } else if (typeof err === 'object' && err !== null && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
      errorMessage = (err as { message: string }).message
    } else {
      errorMessage = 'Script execution failed.'
    }
  }

  const redactionList = [...secretValues]
  const changes: ScriptVariableChange[] = [...mutations.values()].map((mutation) => {
    const isSecret = mutation.secret === true || knownSecretKeys.has(mutation.key)
    if (mutation.action === 'unset') {
      return { action: 'unset', key: mutation.key, secret: isSecret }
    }
    const rawValue = mutation.value ?? ''
    const preview = isSecret
      ? undefined
      : rawValue.length > MAX_PREVIEW_LEN
        ? `${redactSecrets(rawValue.slice(0, MAX_PREVIEW_LEN), redactionList)}…`
        : redactSecrets(rawValue, redactionList)
    return {
      action: 'set',
      key: mutation.key,
      secret: isSecret,
      ...(preview !== undefined ? { valuePreview: preview } : {})
    }
  })

  const logs: ScriptLogEntry[] = rawLogs.map((entry) => ({
    level: entry.level,
    message: redactSecrets(entry.message, redactionList)
  }))

  return {
    result: {
      phase: params.phase,
      durationMs: Math.round((performance.now() - started) * 100) / 100,
      changes,
      logs,
      ...(errorMessage ? { error: redactSecrets(errorMessage, redactionList) } : {})
    },
    mutations: [...mutations.values()],
    secretValues: redactionList
  }
}
