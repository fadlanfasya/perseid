export interface JsonPathEntry {
  path: string
  valuePreview: string
  type: 'string' | 'number' | 'boolean' | 'null' | 'array' | 'object'
  suggestedVarName: string
  suggestedSecret: boolean
}

const SECRET_NAME_PATTERN = /(jwt|token|secret|password|passwd|apikey|api_key|authorization|session)/i
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function sanitizeVarName(segment: string): string {
  const cleaned = segment
    .replace(/[^A-Za-z0-9_$]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '')
  if (!cleaned) return 'value'
  return /^[0-9]/.test(cleaned) ? `v_${cleaned}` : cleaned
}

function previewValue(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.length > 96 ? `${value.slice(0, 96)}…` : value
    return JSON.stringify(trimmed)
  }
  if (value === null) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `Array(${value.length})`
  if (typeof value === 'object') return `Object(${Object.keys(value).length} keys)`
  return String(value)
}

function valueType(value: unknown): JsonPathEntry['type'] {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'object') return 'object'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return 'string'
}

export function extractJsonPaths(rawText: string, maxEntries = 400): JsonPathEntry[] {
  const trimmed = rawText.trim()
  if (!trimmed) return []

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }

  if (parsed === null || typeof parsed !== 'object') {
    return []
  }

  const entries: JsonPathEntry[] = []

  function walk(node: unknown, segments: string[]) {
    if (entries.length >= maxEntries) return
    if (Array.isArray(node)) {
      if (segments.length > 0) {
        const path = segments.join('.')
        const leaf = segments[segments.length - 1]
        entries.push({
          path,
          valuePreview: previewValue(node),
          type: 'array',
          suggestedVarName: sanitizeVarName(leaf),
          suggestedSecret: SECRET_NAME_PATTERN.test(leaf)
        })
      }
      for (let idx = 0; idx < node.length && entries.length < maxEntries; idx++) {
        walk(node[idx], [...segments, String(idx)])
      }
      return
    }

    if (node !== null && typeof node === 'object') {
      const keys = Object.keys(node as Record<string, unknown>)
      if (segments.length > 0 && keys.length === 0) {
        const path = segments.join('.')
        const leaf = segments[segments.length - 1]
        entries.push({
          path,
          valuePreview: '{}',
          type: 'object',
          suggestedVarName: sanitizeVarName(leaf),
          suggestedSecret: SECRET_NAME_PATTERN.test(leaf)
        })
        return
      }
      for (const key of keys) {
        if (entries.length >= maxEntries) break
        walk((node as Record<string, unknown>)[key], [...segments, key])
      }
      return
    }

    if (segments.length > 0) {
      const path = segments.join('.')
      const leaf = segments[segments.length - 1]
      const fallbackLeaf = /^\d+$/.test(leaf) && segments.length >= 2 ? segments[segments.length - 2] : leaf
      entries.push({
        path,
        valuePreview: previewValue(node),
        type: valueType(node),
        suggestedVarName: sanitizeVarName(fallbackLeaf),
        suggestedSecret: SECRET_NAME_PATTERN.test(fallbackLeaf)
      })
    }
  }

  walk(parsed, [])
  return entries
}

export function buildJsAccessor(rootIdentifier: string, dotPath: string): string {
  const segments = dotPath.split('.').filter(Boolean)
  let expr = rootIdentifier
  for (const segment of segments) {
    if (/^\d+$/.test(segment)) {
      expr += `?.[${segment}]`
    } else if (IDENTIFIER_PATTERN.test(segment)) {
      expr += `?.${segment}`
    } else {
      expr += `?.[${JSON.stringify(segment)}]`
    }
  }
  return expr
}

export function buildSetVariableScript(
  dotPath: string,
  options: { variableName?: string; secret?: boolean } = {}
): string {
  const segments = dotPath.split('.').filter(Boolean)
  const rawLeaf = segments[segments.length - 1] ?? 'value'
  const fallbackLeaf = /^\d+$/.test(rawLeaf) && segments.length >= 2 ? segments[segments.length - 2] : rawLeaf
  const varName = options.variableName?.trim() || sanitizeVarName(fallbackLeaf)
  const isSecret = options.secret ?? SECRET_NAME_PATTERN.test(varName)
  const accessor = buildJsAccessor('body', dotPath)
  const setter = isSecret ? 'pm.environment.setSecret' : 'pm.environment.set'

  return [
    'const body = pm.response.json();',
    `const value = ${accessor};`,
    'if (value !== undefined && value !== null) {',
    `  ${setter}(${JSON.stringify(varName)}, value);`,
    '}'
  ].join('\n')
}
