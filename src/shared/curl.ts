import {
  HTTP_METHODS,
  type HttpMethod,
  type KeyValue,
  type MultipartField,
  type RequestBody,
  type RequestDefinition
} from './domain'
import { normalizeHttpUrl } from './url'

export interface CurlParseOptions {
  defaultTimeoutMs?: number
  nameOverride?: string
}

export interface CurlParseResult {
  request: RequestDefinition
  warnings: string[]
}

function makeId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function clampTimeout(value: number | undefined, fallback: number): number {
  const target = value !== undefined && Number.isFinite(value) ? value : fallback
  return Math.min(300_000, Math.max(1_000, Math.round(target)))
}

function decodeAnsiCSequence(source: string, startIndex: number): { char: string; nextIndex: number } {
  const next = source[startIndex + 1]
  if (next === undefined) return { char: '\\', nextIndex: startIndex + 1 }
  switch (next) {
    case 'n': return { char: '\n', nextIndex: startIndex + 2 }
    case 'r': return { char: '\r', nextIndex: startIndex + 2 }
    case 't': return { char: '\t', nextIndex: startIndex + 2 }
    case '\\': return { char: '\\', nextIndex: startIndex + 2 }
    case "'": return { char: "'", nextIndex: startIndex + 2 }
    case '"': return { char: '"', nextIndex: startIndex + 2 }
    case 'b': return { char: '\b', nextIndex: startIndex + 2 }
    case 'f': return { char: '\f', nextIndex: startIndex + 2 }
    case 'v': return { char: '\v', nextIndex: startIndex + 2 }
    case 'x': {
      const hex = source.slice(startIndex + 2, startIndex + 4)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: startIndex + 4 }
      }
      return { char: 'x', nextIndex: startIndex + 2 }
    }
    case 'u': {
      const hex = source.slice(startIndex + 2, startIndex + 6)
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { char: String.fromCharCode(Number.parseInt(hex, 16)), nextIndex: startIndex + 6 }
      }
      return { char: 'u', nextIndex: startIndex + 2 }
    }
    default:
      return { char: next, nextIndex: startIndex + 2 }
  }
}

/**
 * Tokenizes a shell/cURL command line, handling:
 * - POSIX line continuations (`\` + newline)
 * - Windows cmd line continuations (`^` + newline) and `^"` escapes
 * - Single quotes `'...'`
 * - ANSI-C single quotes `$'...'`
 * - Double quotes `"..."` with `\"`, `\\`, `\$`, `` \` ``
 */
export function tokenizeShellCommand(input: string): string[] {
  // Collapse POSIX and Windows cmd line continuations before tokenizing.
  const normalized = input
    .replace(/\\\r?\n/g, ' ')
    .replace(/\^\r?\n/g, ' ')
    .trim()

  const tokens: string[] = []
  let current = ''
  let hasToken = false
  let i = 0

  while (i < normalized.length) {
    const ch = normalized[i]

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      i++
      continue
    }

    // ANSI-C quoting: $'...'
    if (ch === '$' && normalized[i + 1] === "'") {
      hasToken = true
      i += 2
      while (i < normalized.length && normalized[i] !== "'") {
        if (normalized[i] === '\\') {
          const decoded = decodeAnsiCSequence(normalized, i)
          current += decoded.char
          i = decoded.nextIndex
        } else {
          current += normalized[i]
          i++
        }
      }
      if (normalized[i] === "'") i++
      continue
    }

    // Single-quoted string (literal)
    if (ch === "'") {
      hasToken = true
      i++
      while (i < normalized.length && normalized[i] !== "'") {
        current += normalized[i]
        i++
      }
      if (normalized[i] === "'") i++
      continue
    }

    // Double-quoted string
    if (ch === '"') {
      hasToken = true
      i++
      while (i < normalized.length && normalized[i] !== '"') {
        if (normalized[i] === '\\' && i + 1 < normalized.length) {
          const escaped = normalized[i + 1]
          if (escaped === '"' || escaped === '\\' || escaped === '$' || escaped === '`') {
            current += escaped
            i += 2
            continue
          }
          if (escaped === 'n') {
            current += '\n'
            i += 2
            continue
          }
          if (escaped === 't') {
            current += '\t'
            i += 2
            continue
          }
        }
        // Windows cmd copy-as-cURL sometimes emits ^" inside or outside quotes
        if (normalized[i] === '^' && normalized[i + 1] === '"') {
          current += '"'
          i += 2
          continue
        }
        current += normalized[i]
        i++
      }
      if (normalized[i] === '"') i++
      continue
    }

    // Windows cmd caret-quoted string: ^"..."^"
    if (ch === '^' && normalized[i + 1] === '"') {
      hasToken = true
      i += 2
      while (i < normalized.length) {
        if (normalized[i] === '^' && normalized[i + 1] === '\\' && normalized[i + 2] === '^' && normalized[i + 3] === '"') {
          current += '"'
          i += 4
          continue
        }
        if (normalized[i] === '\\' && normalized[i + 1] === '^' && normalized[i + 2] === '"') {
          current += '"'
          i += 3
          continue
        }
        if (normalized[i] === '^' && normalized[i + 1] === '"') {
          i += 2
          break
        }
        if (normalized[i] === '^' && i + 1 < normalized.length) {
          current += normalized[i + 1]
          i += 2
          continue
        }
        current += normalized[i]
        i++
      }
      continue
    }

    // Backslash escape outside quotes
    if (ch === '\\' && i + 1 < normalized.length) {
      hasToken = true
      current += normalized[i + 1]
      i += 2
      continue
    }

    // Windows cmd caret escape outside quotes (e.g. ^&, ^{, ^}, ^")
    if (ch === '^' && i + 1 < normalized.length) {
      hasToken = true
      current += normalized[i + 1]
      i += 2
      continue
    }

    hasToken = true
    current += ch
    i++
  }

  if (hasToken) {
    tokens.push(current)
  }

  return tokens
}

function stripLeadingPrompt(input: string): string {
  return input.trim().replace(/^\$\s+/, '')
}

export function isCurlCommand(input: string): boolean {
  const cleaned = stripLeadingPrompt(input)
  return /^curl(?:\.exe)?(?:\s|$)/i.test(cleaned)
}

/**
 * Splits a multi-command text block containing one or more `curl` commands
 * (separated by blank lines or non-continued newlines starting with `curl`).
 */
export function splitCurlCommands(input: string): string[] {
  const lines = input.replace(/\r\n/g, '\n').split('\n')
  const commands: string[] = []
  let buffer: string[] = []
  let previousContinued = false

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (buffer.length > 0 && !previousContinued) {
        commands.push(buffer.join('\n'))
        buffer = []
      }
      continue
    }
    if (trimmed.startsWith('#') && buffer.length === 0) {
      continue
    }

    const startsNewCurl = !previousContinued && buffer.length > 0 && isCurlCommand(trimmed)
    if (startsNewCurl) {
      commands.push(buffer.join('\n'))
      buffer = [rawLine]
    } else {
      buffer.push(rawLine)
    }
    previousContinued = /(?:\\|\^)\s*$/.test(rawLine)
  }

  if (buffer.length > 0) {
    commands.push(buffer.join('\n'))
  }

  return commands
    .map((cmd) => cmd.trim())
    .filter((cmd) => cmd.length > 0 && isCurlCommand(cmd))
}

function splitUrlAndQuery(rawUrl: string): { baseUrl: string; query: KeyValue[] } {
  const trimmed = rawUrl.trim()
  const hashIndex = trimmed.indexOf('#')
  const withoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const queryIndex = withoutHash.indexOf('?')
  if (queryIndex < 0) {
    return { baseUrl: withoutHash, query: [] }
  }

  const baseUrl = withoutHash.slice(0, queryIndex)
  const rawQuery = withoutHash.slice(queryIndex + 1)
  const query: KeyValue[] = []

  for (const pair of rawQuery.split('&')) {
    if (!pair) continue
    const eqIndex = pair.indexOf('=')
    const rawKey = eqIndex >= 0 ? pair.slice(0, eqIndex) : pair
    const rawVal = eqIndex >= 0 ? pair.slice(eqIndex + 1) : ''
    query.push({
      id: makeId(),
      key: safeDecode(rawKey),
      value: safeDecode(rawVal),
      enabled: true
    })
  }

  return { baseUrl, query }
}

function safeDecode(value: string): string {
  // Preserve {{variable}} placeholders untouched while decoding percent-encoding.
  if (value.includes('{{') && value.includes('}}')) {
    return value.replace(/\+/g, ' ')
  }
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '))
  } catch {
    return value
  }
}

function parseFormEncodedFields(raw: string): KeyValue[] {
  const fields: KeyValue[] = []
  for (const part of raw.split('&')) {
    if (!part) continue
    const eqIndex = part.indexOf('=')
    const key = eqIndex >= 0 ? part.slice(0, eqIndex) : part
    const value = eqIndex >= 0 ? part.slice(eqIndex + 1) : ''
    fields.push({
      id: makeId(),
      key: safeDecode(key),
      value: safeDecode(value),
      enabled: true
    })
  }
  return fields
}

function parseMultipartField(spec: string, forceString: boolean): MultipartField {
  const eqIndex = spec.indexOf('=')
  const key = eqIndex >= 0 ? spec.slice(0, eqIndex).trim() : spec.trim()
  let rawValue = eqIndex >= 0 ? spec.slice(eqIndex + 1) : ''

  // Strip optional `;type=...` or `;filename=...` metadata appended to curl -F specs.
  const semiIndex = rawValue.indexOf(';type=')
  if (semiIndex >= 0) {
    rawValue = rawValue.slice(0, semiIndex)
  }

  if (!forceString && rawValue.startsWith('@')) {
    return {
      type: 'file',
      id: makeId(),
      key,
      filePath: rawValue.slice(1).replace(/^"(.*)"$/, '$1'),
      enabled: true
    }
  }

  return {
    type: 'text',
    id: makeId(),
    key,
    value: rawValue,
    enabled: true
  }
}

function inferRequestName(method: HttpMethod, url: string): string {
  const cleaned = url.replace(/\{\{[^{}]+\}\}/g, 'var')
  try {
    const parsed = new URL(cleaned.includes('://') ? cleaned : `https://${cleaned}`)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : parsed.hostname
    return `${method} ${path}`
  } catch {
    const fallback = url.trim().slice(0, 48)
    return fallback ? `${method} ${fallback}` : `${method} Request`
  }
}

function looksLikeJson(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    // Allow JSON with {{variable}} template tokens (e.g. {"id": {{userId}}})
    return trimmed.includes('{{') && (trimmed.startsWith('{') && trimmed.endsWith('}') || trimmed.startsWith('[') && trimmed.endsWith(']'))
  }
}

function looksLikeXml(value: string): boolean {
  const trimmed = value.trim()
  return trimmed.startsWith('<') && trimmed.endsWith('>')
}

function toBase64(value: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(value, 'utf8').toString('base64')
  }
  if (typeof btoa === 'function') {
    return btoa(unescape(encodeURIComponent(value)))
  }
  return value
}

const VALUE_FLAGS = new Set([
  '-X', '--request',
  '-H', '--header',
  '-d', '--data', '--data-raw', '--data-binary', '--data-ascii', '--data-urlencode',
  '-F', '--form', '--form-string',
  '-u', '--user',
  '-A', '--user-agent',
  '-e', '--referer',
  '-b', '--cookie',
  '-m', '--max-time',
  '--connect-timeout',
  '--url',
  '-o', '--output',
  '-x', '--proxy',
  '--resolve',
  '--cacert', '--cert', '--key'
])

const IGNORED_NO_VALUE_FLAGS = new Set([
  '-i', '--include',
  '-s', '--silent',
  '-S', '--show-error',
  '-v', '--verbose',
  '-L', '--location',
  '-k', '--insecure',
  '--compressed',
  '--http1.1', '--http2',
  '-4', '--ipv4',
  '-6', '--ipv6',
  '-g', '--globoff',
  '-f', '--fail',
  '-N', '--no-buffer',
  '--raw'
])

export function parseCurlCommand(input: string, options: CurlParseOptions = {}): CurlParseResult {
  const cleaned = stripLeadingPrompt(input)
  if (!cleaned) {
    throw new Error('Paste a cURL command to import.')
  }

  const tokens = tokenizeShellCommand(cleaned)
  if (tokens.length === 0 || !/^curl(?:\.exe)?$/i.test(tokens[0])) {
    throw new Error('Input must start with "curl".')
  }

  const warnings: string[] = []
  let explicitMethod: HttpMethod | null = null
  let forceGet = false
  let rawUrl = ''
  const headers: KeyValue[] = []
  const dataParts: { value: string; urlEncode: boolean }[] = []
  const multipartFields: MultipartField[] = []
  let timeoutMs = clampTimeout(options.defaultTimeoutMs, 30_000)

  const addHeader = (key: string, value: string) => {
    const trimmedKey = key.trim()
    if (!trimmedKey) return
    const existing = headers.find((item) => item.key.toLowerCase() === trimmedKey.toLowerCase())
    if (existing) {
      existing.value = value
    } else {
      headers.push({ id: makeId(), key: trimmedKey, value, enabled: true })
    }
  }

  let i = 1
  while (i < tokens.length) {
    const token = tokens[i]

    // Support `--flag=value` syntax
    let flag = token
    let inlineValue: string | undefined
    if (token.startsWith('--') && token.includes('=')) {
      const eqIdx = token.indexOf('=')
      flag = token.slice(0, eqIdx)
      inlineValue = token.slice(eqIdx + 1)
    } else if (/^-[XHFduAebm].+/.test(token)) {
      // Support attached short flags like `-XPOST`, `-d{...}`, `-HAccept:json`
      flag = token.slice(0, 2)
      inlineValue = token.slice(2)
    }

    const consumeValue = (): string => {
      if (inlineValue !== undefined) return inlineValue
      i++
      if (i >= tokens.length) {
        throw new Error(`Missing value after "${flag}".`)
      }
      return tokens[i]
    }

    if (flag === '-X' || flag === '--request') {
      const candidate = consumeValue().trim().toUpperCase()
      if ((HTTP_METHODS as readonly string[]).includes(candidate)) {
        explicitMethod = candidate as HttpMethod
      } else {
        warnings.push(`Unsupported HTTP method "${candidate}"; defaulted to GET.`)
        explicitMethod = 'GET'
      }
    } else if (flag === '-I' || flag === '--head') {
      explicitMethod = 'HEAD'
    } else if (flag === '-G' || flag === '--get') {
      forceGet = true
    } else if (flag === '--url') {
      rawUrl = consumeValue().trim()
    } else if (flag === '-H' || flag === '--header') {
      const rawHeader = consumeValue()
      const colonIdx = rawHeader.indexOf(':')
      if (colonIdx > 0) {
        const key = rawHeader.slice(0, colonIdx).trim()
        const value = rawHeader.slice(colonIdx + 1).trim()
        addHeader(key, value)
        if (key.toLowerCase() === 'authorization') {
          warnings.push('Authorization header imported as a plain header; consider moving credentials into an Environment secret.')
        }
      } else if (rawHeader.endsWith(';')) {
        // curl uses `-H "Header;"` to send an empty header
        addHeader(rawHeader.slice(0, -1).trim(), '')
      } else if (rawHeader.trim()) {
        warnings.push(`Ignored malformed header "${rawHeader}".`)
      }
    } else if (flag === '-A' || flag === '--user-agent') {
      addHeader('User-Agent', consumeValue())
    } else if (flag === '-e' || flag === '--referer') {
      addHeader('Referer', consumeValue())
    } else if (flag === '-b' || flag === '--cookie') {
      addHeader('Cookie', consumeValue())
    } else if (flag === '-u' || flag === '--user') {
      const credentials = consumeValue()
      addHeader('Authorization', `Basic ${toBase64(credentials)}`)
      warnings.push('Basic auth (-u) was imported as an Authorization header; move credentials into an Environment secret for encryption.')
    } else if (
      flag === '-d' ||
      flag === '--data' ||
      flag === '--data-raw' ||
      flag === '--data-binary' ||
      flag === '--data-ascii' ||
      flag === '--data-urlencode'
    ) {
      const value = consumeValue()
      dataParts.push({ value, urlEncode: flag === '--data-urlencode' })
    } else if (flag === '-F' || flag === '--form' || flag === '--form-string') {
      const spec = consumeValue()
      multipartFields.push(parseMultipartField(spec, flag === '--form-string'))
    } else if (flag === '-m' || flag === '--max-time') {
      const seconds = Number.parseFloat(consumeValue())
      if (Number.isFinite(seconds) && seconds > 0) {
        timeoutMs = clampTimeout(seconds * 1_000, timeoutMs)
      }
    } else if (IGNORED_NO_VALUE_FLAGS.has(flag)) {
      if (flag === '-k' || flag === '--insecure') {
        warnings.push('Flag "-k/--insecure" is not applied by Perseid (TLS verification stays enabled).')
      }
    } else if (VALUE_FLAGS.has(flag)) {
      consumeValue()
      warnings.push(`Ignored unsupported cURL option "${flag}".`)
    } else if (flag.startsWith('-')) {
      warnings.push(`Ignored unrecognized cURL flag "${flag}".`)
    } else if (!rawUrl) {
      rawUrl = token.trim()
    } else {
      warnings.push(`Ignored extra positional argument "${token}".`)
    }

    i++
  }

  if (!rawUrl) {
    throw new Error('No URL found in cURL command.')
  }

  const normalizedRawUrl = rawUrl.includes('{{') ? rawUrl : normalizeHttpUrl(rawUrl)
  const { baseUrl, query } = splitUrlAndQuery(normalizedRawUrl)

  const contentTypeHeader = headers.find((item) => item.key.toLowerCase() === 'content-type')?.value.toLowerCase() ?? ''
  const hasBodyInput = dataParts.length > 0 || multipartFields.length > 0

  let method: HttpMethod
  if (forceGet) {
    method = 'GET'
  } else if (explicitMethod) {
    method = explicitMethod
  } else if (hasBodyInput) {
    method = 'POST'
  } else {
    method = 'GET'
  }

  let body: RequestBody = { type: 'none' }

  if (forceGet && dataParts.length > 0) {
    const combined = dataParts.map((part) => part.value).join('&')
    query.push(...parseFormEncodedFields(combined))
  } else if (multipartFields.length > 0) {
    body = { type: 'multipart', fields: multipartFields }
  } else if (dataParts.length > 0) {
    const anyUrlEncode = dataParts.some((part) => part.urlEncode)
    const combined = dataParts.map((part) => part.value).join(anyUrlEncode || contentTypeHeader.includes('x-www-form-urlencoded') ? '&' : '\n')

    if (anyUrlEncode || contentTypeHeader.includes('application/x-www-form-urlencoded')) {
      body = { type: 'urlencoded', fields: parseFormEncodedFields(combined) }
    } else if (contentTypeHeader.includes('json') || looksLikeJson(combined)) {
      let formatted = combined
      try {
        formatted = JSON.stringify(JSON.parse(combined), null, 2)
      } catch {
        // Keep original string if it contains {{variables}} or partial JSON
      }
      body = { type: 'raw', format: 'json', content: formatted }
    } else if (contentTypeHeader.includes('xml') || looksLikeXml(combined)) {
      body = { type: 'raw', format: 'xml', content: combined }
    } else {
      body = { type: 'raw', format: 'text', content: combined }
    }
  }

  const request: RequestDefinition = {
    id: makeId(),
    name: options.nameOverride?.trim() || inferRequestName(method, baseUrl),
    method,
    url: baseUrl,
    query,
    headers,
    auth: { type: 'none' },
    body,
    timeoutMs
  }

  return { request, warnings }
}
