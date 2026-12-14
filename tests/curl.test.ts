import { describe, expect, it } from 'vitest'
import { importCollectionContent } from '../src/shared/collection-import'
import { isCurlCommand, parseCurlCommand, splitCurlCommands, tokenizeShellCommand } from '../src/shared/curl'

describe('cURL parser and importer', () => {
  it('detects cURL commands including prompt prefixes and curl.exe', () => {
    expect(isCurlCommand('curl https://api.example.com/health')).toBe(true)
    expect(isCurlCommand('$ curl -X POST https://api.example.com/login')).toBe(true)
    expect(isCurlCommand('curl.exe https://api.example.com/items')).toBe(true)
    expect(isCurlCommand('{"openapi": "3.1.0"}')).toBe(false)
  })

  it('tokenizes multiline POSIX and Windows cmd continuations with quotes', () => {
    const posix = [
      'curl -X POST \\',
      "  'https://api.example.com/users' \\",
      '  -H "Authorization: Bearer tok_123" \\',
      `  --data-raw $'{"name":"Ada\\nLovelace"}'`
    ].join('\n')
    const tokens = tokenizeShellCommand(posix)
    expect(tokens).toEqual([
      'curl',
      '-X',
      'POST',
      'https://api.example.com/users',
      '-H',
      'Authorization: Bearer tok_123',
      '--data-raw',
      '{"name":"Ada\nLovelace"}'
    ])

    const winCmd = [
      'curl ^"https://api.example.com/items^" ^',
      '  -H ^"Accept: application/json^"'
    ].join('\r\n')
    expect(tokenizeShellCommand(winCmd)).toEqual([
      'curl',
      'https://api.example.com/items',
      '-H',
      'Accept: application/json'
    ])
  })

  it('parses POST JSON request with headers, query params, and timeout', () => {
    const cmd = `curl -X POST 'https://api.example.com/v1/users?role=admin&active=true' \\
      -H 'Content-Type: application/json' \\
      -H 'X-Trace-Id: abc-123' \\
      -A 'PerseidTest/1.0' \\
      -m 12 \\
      --data-raw '{"email":"ada@example.com","roles":["owner"]}'`

    const { request, warnings } = parseCurlCommand(cmd)
    expect(warnings).toEqual([])
    expect(request.method).toBe('POST')
    expect(request.url).toBe('https://api.example.com/v1/users')
    expect(request.name).toBe('POST /v1/users')
    expect(request.timeoutMs).toBe(12_000)
    expect(request.query.map((q) => [q.key, q.value])).toEqual([
      ['role', 'admin'],
      ['active', 'true']
    ])
    expect(request.headers.map((h) => [h.key, h.value])).toEqual([
      ['Content-Type', 'application/json'],
      ['X-Trace-Id', 'abc-123'],
      ['User-Agent', 'PerseidTest/1.0']
    ])
    expect(request.body.type).toBe('raw')
    if (request.body.type === 'raw') {
      expect(request.body.format).toBe('json')
      expect(JSON.parse(request.body.content)).toEqual({
        email: 'ada@example.com',
        roles: ['owner']
      })
    }
  })

  it('defaults to POST when body data is provided without -X and supports -G for query data', () => {
    const implicitPost = parseCurlCommand(`curl https://api.example.com/login -d 'user=ada&pass=secret' -H 'Content-Type: application/x-www-form-urlencoded'`)
    expect(implicitPost.request.method).toBe('POST')
    expect(implicitPost.request.body.type).toBe('urlencoded')
    if (implicitPost.request.body.type === 'urlencoded') {
      expect(implicitPost.request.body.fields.map((f) => [f.key, f.value])).toEqual([
        ['user', 'ada'],
        ['pass', 'secret']
      ])
    }

    const getWithData = parseCurlCommand(`curl -G https://api.example.com/search --data-urlencode 'q=meteor shower' -d 'page=2'`)
    expect(getWithData.request.method).toBe('GET')
    expect(getWithData.request.body).toEqual({ type: 'none' })
    expect(getWithData.request.query.map((q) => [q.key, q.value])).toEqual([
      ['q', 'meteor shower'],
      ['page', '2']
    ])
  })

  it('parses multipart forms with text and file fields', () => {
    const { request } = parseCurlCommand(`curl -F 'title=Launch' -F 'avatar=@/tmp/logo.png;type=image/png' https://api.example.com/upload`)
    expect(request.method).toBe('POST')
    expect(request.body.type).toBe('multipart')
    if (request.body.type === 'multipart') {
      expect(request.body.fields).toHaveLength(2)
      expect(request.body.fields[0]).toMatchObject({ type: 'text', key: 'title', value: 'Launch' })
      expect(request.body.fields[1]).toMatchObject({ type: 'file', key: 'avatar', filePath: '/tmp/logo.png' })
    }
  })

  it('imports single or multiple cURL commands via importCollectionContent', () => {
    const multi = [
      'curl https://api.example.com/health',
      '',
      'curl -X DELETE https://api.example.com/users/42 -H "Authorization: Bearer secret123"'
    ].join('\n')

    expect(splitCurlCommands(multi)).toHaveLength(2)

    const imported = importCollectionContent(multi, { nameOverride: 'Smoke cURL' })
    expect(imported.format).toBe('curl')
    expect(imported.requestCount).toBe(2)
    expect(imported.collections[0].name).toBe('Smoke cURL')
    expect(imported.collections[0].requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET https://api.example.com/health',
      'DELETE https://api.example.com/users/42'
    ])
    expect(imported.warnings.some((w) => w.includes('Authorization header'))).toBe(true)
  })
})
