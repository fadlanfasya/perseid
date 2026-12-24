import type { Environment, KeyValue, RequestDefinition } from './domain'
import { normalizeHttpUrl } from './url'

export type SnippetLanguage = 'curl' | 'fetch' | 'axios' | 'python' | 'go' | 'http'

export interface SnippetLanguageOption {
  id: SnippetLanguage
  label: string
}

export const SNIPPET_LANGUAGES: SnippetLanguageOption[] = [
  { id: 'curl', label: 'cURL' },
  { id: 'fetch', label: 'JS fetch' },
  { id: 'axios', label: 'JS axios' },
  { id: 'python', label: 'Python requests' },
  { id: 'go', label: 'Go net/http' },
  { id: 'http', label: 'Raw HTTP' }
]

export interface CodeSnippetOptions {
  environment?: Environment
  resolveVariables?: boolean
}

export interface CodeSnippetResult {
  language: SnippetLanguage
  code: string
  notes: string[]
}

function buildPlaintextMap(environment?: Environment): Map<string, string> {
  const map = new Map<string, string>()
  if (!environment) return map
  for (const variable of environment.variables) {
    if (!variable.enabled || variable.secret) continue
    const key = variable.key.trim()
    if (key) map.set(key, variable.value)
  }
  return map
}

function findSecretPlaceholder(secretId: string, environment: Environment | undefined, fallback: string): string {
  const match = environment?.variables.find((item) => item.id === secretId && item.key.trim())
  return match ? `{{${match.key.trim()}}}` : fallback
}

function resolveText(value: string, vars: Map<string, string>, enabled: boolean): string {
  if (!enabled || vars.size === 0) return value
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (match, rawKey: string) => {
    const resolved = vars.get(rawKey.trim())
    return resolved !== undefined ? resolved : match
  })
}

function buildEffectiveUrl(
  rawUrl: string,
  queryParams: { key: string; value: string }[]
): string {
  const base = rawUrl.trim() || 'https://api.example.com'
  const normalized = base.includes('{{') ? base : normalizeHttpUrl(base)
  if (queryParams.length === 0) return normalized

  const encoded = queryParams
    .map((item) => {
      const k = encodeQueryPart(item.key)
      const v = encodeQueryPart(item.value)
      return `${k}=${v}`
    })
    .join('&')

  const separator = normalized.includes('?') ? '&' : '?'
  return `${normalized}${separator}${encoded}`
}

function encodeQueryPart(value: string): string {
  if (value.includes('{{') && value.includes('}}')) {
    return value
  }
  return encodeURIComponent(value)
}

function escapeSingleQuotes(value: string): string {
  return value.replace(/'/g, "'\\''")
}

function escapeDoubleQuotes(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
}

interface PreparedRequest {
  method: string
  url: string
  headers: { key: string; value: string }[]
  body: RequestDefinition['body']
  notes: string[]
}

function prepareRequest(request: RequestDefinition, options: CodeSnippetOptions): PreparedRequest {
  const vars = buildPlaintextMap(options.environment)
  const resolve = options.resolveVariables === true
  const notes: string[] = []

  const queryParams: { key: string; value: string }[] = request.query
    .filter((item: KeyValue) => item.enabled && item.key.trim())
    .map((item) => ({
      key: resolveText(item.key.trim(), vars, resolve),
      value: resolveText(item.value, vars, resolve)
    }))

  const headers: { key: string; value: string }[] = request.headers
    .filter((item: KeyValue) => item.enabled && item.key.trim())
    .map((item) => ({
      key: resolveText(item.key.trim(), vars, resolve),
      value: resolveText(item.value, vars, resolve)
    }))

  const hasHeader = (name: string) => headers.some((h) => h.key.toLowerCase() === name.toLowerCase())

  // Represent Auth safely using secret placeholders (never exposing secret plaintext).
  if (request.auth.type === 'bearer') {
    const tokenPlaceholder = findSecretPlaceholder(request.auth.tokenSecretId, options.environment, '<BEARER_TOKEN>')
    if (!hasHeader('authorization')) {
      headers.push({ key: 'Authorization', value: `Bearer ${tokenPlaceholder}` })
    }
    notes.push('Secret credentials are kept as placeholders and never exported in plaintext.')
  } else if (request.auth.type === 'basic') {
    const user = resolveText(request.auth.username || '<USERNAME>', vars, resolve)
    const passPlaceholder = findSecretPlaceholder(request.auth.passwordSecretId, options.environment, '<PASSWORD>')
    if (!hasHeader('authorization')) {
      headers.push({ key: 'Authorization', value: `Basic <base64(${user}:${passPlaceholder})>` })
    }
    notes.push('Basic auth password is kept as a placeholder and never exported in plaintext.')
  } else if (request.auth.type === 'apiKey') {
    const keyName = resolveText(request.auth.key.trim() || 'X-API-Key', vars, resolve)
    const valuePlaceholder = findSecretPlaceholder(request.auth.valueSecretId, options.environment, '<API_KEY>')
    if (request.auth.placement === 'header') {
      if (!hasHeader(keyName)) {
        headers.push({ key: keyName, value: valuePlaceholder })
      }
    } else {
      queryParams.push({ key: keyName, value: valuePlaceholder })
    }
    notes.push('API key secret is kept as a placeholder and never exported in plaintext.')
  } else if (request.auth.type === 'oauth2') {
    const prefix = request.auth.headerPrefix?.trim() || 'Bearer'
    if (!hasHeader('authorization')) {
      headers.push({ key: 'Authorization', value: `${prefix} <OAUTH2_ACCESS_TOKEN>` })
    }
    notes.push(`OAuth 2.0 (${request.auth.grantType}) access token is represented as a placeholder and never exported in plaintext.`)
  }

  let body: RequestDefinition['body'] = request.body
  if (request.body.type === 'raw') {
    body = {
      type: 'raw',
      format: request.body.format,
      content: resolveText(request.body.content, vars, resolve)
    }
    if (!hasHeader('content-type')) {
      const mime =
        request.body.format === 'json'
          ? 'application/json'
          : request.body.format === 'xml'
            ? 'application/xml'
            : 'text/plain'
      headers.push({ key: 'Content-Type', value: mime })
    }
  } else if (request.body.type === 'graphql') {
    const resolvedQuery = resolveText(request.body.query, vars, resolve)
    const resolvedVarsText = resolveText(request.body.variables, vars, resolve).trim()
    let parsedVars: unknown
    if (resolvedVarsText) {
      try {
        parsedVars = JSON.parse(resolvedVarsText)
      } catch {
        parsedVars = resolvedVarsText
      }
    }
    const payload = parsedVars !== undefined ? { query: resolvedQuery, variables: parsedVars } : { query: resolvedQuery }
    body = { type: 'raw', format: 'json', content: JSON.stringify(payload, null, 2) }
    if (!hasHeader('content-type')) {
      headers.push({ key: 'Content-Type', value: 'application/json' })
    }
  } else if (request.body.type === 'urlencoded') {
    const fields = request.body.fields
      .filter((f) => f.enabled && f.key.trim())
      .map((f) => ({
        ...f,
        key: resolveText(f.key.trim(), vars, resolve),
        value: resolveText(f.value, vars, resolve)
      }))
    body = { type: 'urlencoded', fields }
    if (!hasHeader('content-type')) {
      headers.push({ key: 'Content-Type', value: 'application/x-www-form-urlencoded' })
    }
  } else if (request.body.type === 'multipart') {
    const fields = request.body.fields
      .filter((f) => f.enabled && f.key.trim())
      .map((f) =>
        f.type === 'text'
          ? { ...f, key: resolveText(f.key.trim(), vars, resolve), value: resolveText(f.value, vars, resolve) }
          : { ...f, key: resolveText(f.key.trim(), vars, resolve), filePath: resolveText(f.filePath, vars, resolve) }
      )
    body = { type: 'multipart', fields }
  }

  const resolvedUrl = resolveText(request.url, vars, resolve)
  const url = buildEffectiveUrl(resolvedUrl, queryParams)

  return { method: request.method, url, headers, body, notes }
}

function renderCurl(req: PreparedRequest): string {
  const lines: string[] = []
  const methodFlag = req.method === 'GET' && req.body.type === 'none' ? '' : `-X ${req.method} `
  lines.push(`curl ${methodFlag}'${escapeSingleQuotes(req.url)}'`)

  for (const header of req.headers) {
    lines.push(`  -H '${escapeSingleQuotes(`${header.key}: ${header.value}`)}'`)
  }

  if (req.body.type === 'raw' && req.body.content.length > 0) {
    lines.push(`  --data-raw '${escapeSingleQuotes(req.body.content)}'`)
  } else if (req.body.type === 'urlencoded') {
    for (const field of req.body.fields) {
      lines.push(`  --data-urlencode '${escapeSingleQuotes(`${field.key}=${field.value}`)}'`)
    }
  } else if (req.body.type === 'multipart') {
    for (const field of req.body.fields) {
      if (field.type === 'file') {
        if (field.encoding === 'base64' || field.encoding === 'dataUrl') {
          lines.push(`  -F '${escapeSingleQuotes(`${field.key}=<${field.encoding}:${field.filePath || '/path/to/file'}>`)}'`)
        } else {
          lines.push(`  -F '${escapeSingleQuotes(`${field.key}=@${field.filePath || '/path/to/file'}`)}'`)
        }
      } else {
        lines.push(`  -F '${escapeSingleQuotes(`${field.key}=${field.value}`)}'`)
      }
    }
  }

  return lines.join(' \\\n')
}

function renderFetch(req: PreparedRequest): string {
  const lines: string[] = []
  const headersObj: Record<string, string> = {}
  for (const h of req.headers) {
    if (req.body.type === 'multipart' && h.key.toLowerCase() === 'content-type') continue
    headersObj[h.key] = h.value
  }

  let bodyExpr: string | null = null
  if (req.body.type === 'raw' && req.body.content.length > 0) {
    if (req.body.format === 'json') {
      try {
        const parsed = JSON.parse(req.body.content)
        bodyExpr = `JSON.stringify(${JSON.stringify(parsed, null, 2).replace(/\n/g, '\n  ')})`
      } catch {
        bodyExpr = JSON.stringify(req.body.content)
      }
    } else {
      bodyExpr = JSON.stringify(req.body.content)
    }
  } else if (req.body.type === 'urlencoded') {
    lines.push('const params = new URLSearchParams();')
    for (const f of req.body.fields) {
      lines.push(`params.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`)
    }
    lines.push('')
    bodyExpr = 'params'
  } else if (req.body.type === 'multipart') {
    lines.push('const formData = new FormData();')
    for (const f of req.body.fields) {
      if (f.type === 'file') {
        lines.push(`// Attach file: ${f.filePath || '/path/to/file'}`)
        lines.push(`formData.append(${JSON.stringify(f.key)}, fileBlob);`)
      } else {
        lines.push(`formData.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`)
      }
    }
    lines.push('')
    bodyExpr = 'formData'
  }

  const initEntries: string[] = [`  method: ${JSON.stringify(req.method)}`]
  if (Object.keys(headersObj).length > 0) {
    const formattedHeaders = JSON.stringify(headersObj, null, 2).replace(/\n/g, '\n  ')
    initEntries.push(`  headers: ${formattedHeaders}`)
  }
  if (bodyExpr) {
    initEntries.push(`  body: ${bodyExpr}`)
  }

  lines.push(`const response = await fetch(${JSON.stringify(req.url)}, {`)
  lines.push(initEntries.join(',\n'))
  lines.push('});')
  lines.push('')
  lines.push('const data = await response.text();')
  lines.push('console.log(response.status, data);')

  return lines.join('\n')
}

function renderAxios(req: PreparedRequest): string {
  const lines: string[] = ["import axios from 'axios';", '']
  const headersObj: Record<string, string> = {}
  for (const h of req.headers) {
    if (req.body.type === 'multipart' && h.key.toLowerCase() === 'content-type') continue
    headersObj[h.key] = h.value
  }

  let dataExpr: string | null = null
  if (req.body.type === 'raw' && req.body.content.length > 0) {
    if (req.body.format === 'json') {
      try {
        const parsed = JSON.parse(req.body.content)
        dataExpr = JSON.stringify(parsed, null, 2).replace(/\n/g, '\n  ')
      } catch {
        dataExpr = JSON.stringify(req.body.content)
      }
    } else {
      dataExpr = JSON.stringify(req.body.content)
    }
  } else if (req.body.type === 'urlencoded') {
    lines.push('const params = new URLSearchParams();')
    for (const f of req.body.fields) {
      lines.push(`params.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`)
    }
    lines.push('')
    dataExpr = 'params'
  } else if (req.body.type === 'multipart') {
    lines.push('const formData = new FormData();')
    for (const f of req.body.fields) {
      if (f.type === 'file') {
        lines.push(`// Attach file: ${f.filePath || '/path/to/file'}`)
        lines.push(`formData.append(${JSON.stringify(f.key)}, fileBlob);`)
      } else {
        lines.push(`formData.append(${JSON.stringify(f.key)}, ${JSON.stringify(f.value)});`)
      }
    }
    lines.push('')
    dataExpr = 'formData'
  }

  const configEntries: string[] = [
    `  method: ${JSON.stringify(req.method.toLowerCase())}`,
    `  url: ${JSON.stringify(req.url)}`
  ]
  if (Object.keys(headersObj).length > 0) {
    const formattedHeaders = JSON.stringify(headersObj, null, 2).replace(/\n/g, '\n  ')
    configEntries.push(`  headers: ${formattedHeaders}`)
  }
  if (dataExpr) {
    configEntries.push(`  data: ${dataExpr}`)
  }

  lines.push('const response = await axios.request({')
  lines.push(configEntries.join(',\n'))
  lines.push('});')
  lines.push('')
  lines.push('console.log(response.status, response.data);')

  return lines.join('\n')
}

function renderPython(req: PreparedRequest): string {
  const lines: string[] = ['import requests', '']
  lines.push(`url = ${JSON.stringify(req.url)}`)

  const headersObj: Record<string, string> = {}
  for (const h of req.headers) {
    if (req.body.type === 'multipart' && h.key.toLowerCase() === 'content-type') continue
    headersObj[h.key] = h.value
  }

  const callArgs: string[] = [JSON.stringify(req.method), 'url']

  if (Object.keys(headersObj).length > 0) {
    lines.push(`headers = ${JSON.stringify(headersObj, null, 2)}`)
    callArgs.push('headers=headers')
  }

  if (req.body.type === 'raw' && req.body.content.length > 0) {
    if (req.body.format === 'json') {
      try {
        const parsed = JSON.parse(req.body.content)
        const pyJson = JSON.stringify(parsed, null, 2)
          .replace(/\btrue\b/g, 'True')
          .replace(/\bfalse\b/g, 'False')
          .replace(/\bnull\b/g, 'None')
        lines.push(`payload = ${pyJson}`)
        callArgs.push('json=payload')
      } catch {
        lines.push(`payload = ${JSON.stringify(req.body.content)}`)
        callArgs.push('data=payload')
      }
    } else {
      lines.push(`payload = ${JSON.stringify(req.body.content)}`)
      callArgs.push('data=payload')
    }
  } else if (req.body.type === 'urlencoded') {
    const map: Record<string, string> = {}
    for (const f of req.body.fields) map[f.key] = f.value
    lines.push(`payload = ${JSON.stringify(map, null, 2)}`)
    callArgs.push('data=payload')
  } else if (req.body.type === 'multipart') {
    const textFields = req.body.fields.filter((f) => f.type === 'text')
    const fileFields = req.body.fields.filter((f) => f.type === 'file')
    if (textFields.length > 0) {
      const map: Record<string, string> = {}
      for (const f of textFields) map[f.key] = f.value
      lines.push(`payload = ${JSON.stringify(map, null, 2)}`)
      callArgs.push('data=payload')
    }
    if (fileFields.length > 0) {
      lines.push('files = [')
      for (const f of fileFields) {
        lines.push(`  (${JSON.stringify(f.key)}, open(${JSON.stringify(f.filePath || '/path/to/file')}, "rb")),`)
      }
      lines.push(']')
      callArgs.push('files=files')
    }
  }

  lines.push('')
  lines.push(`response = requests.request(${callArgs.join(', ')})`)
  lines.push('print(response.status_code, response.text)')
  return lines.join('\n')
}

function renderGo(req: PreparedRequest): string {
  const hasRawBody = req.body.type === 'raw' && req.body.content.length > 0
  const hasUrlencoded = req.body.type === 'urlencoded' && req.body.fields.length > 0
  const hasMultipart = req.body.type === 'multipart' && req.body.fields.length > 0
  const needsStrings = hasRawBody || hasUrlencoded
  const needsNetUrl = hasUrlencoded

  const imports = ['"fmt"', '"io"', '"net/http"']
  if (needsNetUrl) imports.push('"net/url"')
  if (needsStrings) imports.push('"strings"')
  if (hasMultipart) imports.push('"bytes"', '"mime/multipart"')

  const lines: string[] = [
    'package main',
    '',
    'import (',
    ...imports.map((imp) => `\t${imp}`),
    ')',
    '',
    'func main() {'
  ]

  let bodyArg = 'nil'
  if (hasRawBody && req.body.type === 'raw') {
    lines.push(`\tbody := strings.NewReader("${escapeDoubleQuotes(req.body.content)}")`)
    bodyArg = 'body'
  } else if (hasUrlencoded && req.body.type === 'urlencoded') {
    lines.push('\tform := url.Values{}')
    for (const f of req.body.fields) {
      lines.push(`\tform.Add("${escapeDoubleQuotes(f.key)}", "${escapeDoubleQuotes(f.value)}")`)
    }
    lines.push('\tbody := strings.NewReader(form.Encode())')
    bodyArg = 'body'
  } else if (hasMultipart && req.body.type === 'multipart') {
    lines.push('\tvar buf bytes.Buffer')
    lines.push('\twriter := multipart.NewWriter(&buf)')
    for (const f of req.body.fields) {
      if (f.type === 'file') {
        lines.push(`\t// Add file field "${escapeDoubleQuotes(f.key)}" from ${f.filePath || '/path/to/file'}`)
      } else {
        lines.push(`\t_ = writer.WriteField("${escapeDoubleQuotes(f.key)}", "${escapeDoubleQuotes(f.value)}")`)
      }
    }
    lines.push('\t_ = writer.Close()')
    bodyArg = '&buf'
  }

  lines.push(`\treq, err := http.NewRequest("${escapeDoubleQuotes(req.method)}", "${escapeDoubleQuotes(req.url)}", ${bodyArg})`)
  lines.push('\tif err != nil {')
  lines.push('\t\tpanic(err)')
  lines.push('\t}')

  for (const h of req.headers) {
    if (hasMultipart && h.key.toLowerCase() === 'content-type') continue
    lines.push(`\treq.Header.Set("${escapeDoubleQuotes(h.key)}", "${escapeDoubleQuotes(h.value)}")`)
  }
  if (hasMultipart) {
    lines.push('\treq.Header.Set("Content-Type", writer.FormDataContentType())')
  }

  lines.push('')
  lines.push('\tresp, err := http.DefaultClient.Do(req)')
  lines.push('\tif err != nil {')
  lines.push('\t\tpanic(err)')
  lines.push('\t}')
  lines.push('\tdefer resp.Body.Close()')
  lines.push('')
  lines.push('\tdata, _ := io.ReadAll(resp.Body)')
  lines.push('\tfmt.Println(resp.StatusCode, string(data))')
  lines.push('}')

  return lines.join('\n')
}

function renderRawHttp(req: PreparedRequest): string {
  let host = 'api.example.com'
  let path = '/'
  try {
    const safeUrl = req.url.replace(/\{\{[^{}]+\}\}/g, 'PLACEHOLDER')
    const parsed = new URL(safeUrl.includes('://') ? safeUrl : `https://${safeUrl}`)
    host = parsed.host
    // Preserve original query/path tokens when possible
    const idx = req.url.indexOf('://')
    if (idx >= 0) {
      const rest = req.url.slice(idx + 3)
      const slash = rest.indexOf('/')
      host = slash >= 0 ? rest.slice(0, slash) : rest
      path = slash >= 0 ? rest.slice(slash) : '/'
    } else {
      path = `${parsed.pathname}${parsed.search}` || '/'
    }
  } catch {
    path = req.url
  }

  const lines: string[] = [`${req.method} ${path} HTTP/1.1`, `Host: ${host}`]
  for (const h of req.headers) {
    if (h.key.toLowerCase() === 'host') continue
    lines.push(`${h.key}: ${h.value}`)
  }

  let bodyText = ''
  if (req.body.type === 'raw') {
    bodyText = req.body.content
  } else if (req.body.type === 'urlencoded') {
    bodyText = req.body.fields
      .map((f) => `${encodeQueryPart(f.key)}=${encodeQueryPart(f.value)}`)
      .join('&')
  } else if (req.body.type === 'multipart') {
    const boundary = '----PerseidFormBoundary'
    if (!req.headers.some((h) => h.key.toLowerCase() === 'content-type')) {
      lines.push(`Content-Type: multipart/form-data; boundary=${boundary}`)
    }
    const parts = req.body.fields.map((f) => {
      if (f.type === 'file') {
        return `--${boundary}\nContent-Disposition: form-data; name="${f.key}"; filename="${f.filePath || 'file'}"\n\n<binary file contents>`
      }
      return `--${boundary}\nContent-Disposition: form-data; name="${f.key}"\n\n${f.value}`
    })
    bodyText = `${parts.join('\n')}\n--${boundary}--`
  }

  if (bodyText) {
    lines.push('', bodyText)
  }

  return lines.join('\n')
}

export function generateCodeSnippet(
  request: RequestDefinition,
  language: SnippetLanguage,
  options: CodeSnippetOptions = {}
): CodeSnippetResult {
  const prepared = prepareRequest(request, options)
  let code: string
  switch (language) {
    case 'curl':
      code = renderCurl(prepared)
      break
    case 'fetch':
      code = renderFetch(prepared)
      break
    case 'axios':
      code = renderAxios(prepared)
      break
    case 'python':
      code = renderPython(prepared)
      break
    case 'go':
      code = renderGo(prepared)
      break
    case 'http':
      code = renderRawHttp(prepared)
      break
  }
  return { language, code, notes: prepared.notes }
}
