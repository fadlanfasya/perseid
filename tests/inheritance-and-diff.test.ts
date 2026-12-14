import { describe, expect, it } from 'vitest'
import { resolveEffectiveRequest } from '../src/shared/inheritance'
import { computeLineDiff } from '../src/shared/text-diff'
import { CookieJar } from '../src/main/cookie-jar'
import { createCollection, createFolder, createRequest } from '../src/renderer/src/workspace-utils'

describe('collection and folder inheritance', () => {
  it('merges ancestor headers outer-to-inner and lets child headers override case-insensitively', () => {
    const col = createCollection()
    col.name = 'API'
    col.headers = [
      { id: 'h1', key: 'X-App', value: 'perseid', enabled: true },
      { id: 'h2', key: 'X-Tenant', value: 'root', enabled: true },
      { id: 'h3', key: 'X-Disabled', value: 'skip', enabled: false }
    ]
    col.auth = { type: 'bearer', tokenSecretId: 'root-token' }

    const folder = createFolder()
    folder.name = 'Admin'
    folder.headers = [
      { id: 'fh1', key: 'x-tenant', value: 'admin-folder', enabled: true },
      { id: 'fh2', key: 'X-Scope', value: 'write', enabled: true }
    ]
    folder.auth = { type: 'apiKey', key: 'X-Admin-Key', placement: 'header', valueSecretId: 'admin-key' }

    const req = createRequest()
    req.name = 'Delete User'
    req.auth = { type: 'inherit' }
    req.headers = [
      { id: 'rh1', key: 'X-Scope', value: 'super-admin', enabled: true }
    ]
    folder.requests.push(req)
    col.folders.push(folder)

    const { effectiveRequest, inheritedAuth, inheritedHeaders } = resolveEffectiveRequest(req, [col])

    expect(effectiveRequest.auth).toEqual({
      type: 'apiKey',
      key: 'X-Admin-Key',
      placement: 'header',
      valueSecretId: 'admin-key'
    })
    expect(inheritedAuth?.sourceName).toBe('Admin')

    const headerMap = new Map(effectiveRequest.headers.map((h) => [h.key.toLowerCase(), h.value]))
    expect(headerMap.get('x-app')).toBe('perseid')
    expect(headerMap.get('x-tenant')).toBe('admin-folder')
    expect(headerMap.get('x-scope')).toBe('super-admin')
    expect(headerMap.has('x-disabled')).toBe(false)

    const scopeEntry = inheritedHeaders.find((h) => h.key.toLowerCase() === 'x-scope')
    expect(scopeEntry?.overridden).toBe(true)
  })

  it('respects explicit auth: none and falls back to collection auth when folder has none', () => {
    const col = createCollection()
    col.name = 'Root'
    col.auth = { type: 'bearer', tokenSecretId: 'tok-1' }

    const folder = createFolder()
    folder.name = 'Public'
    folder.auth = { type: 'none' }

    const inheritReq = createRequest()
    inheritReq.auth = { type: 'inherit' }

    const optOutReq = createRequest()
    optOutReq.auth = { type: 'none' }

    folder.requests.push(inheritReq, optOutReq)
    col.folders.push(folder)

    const resolvedInherit = resolveEffectiveRequest(inheritReq, [col])
    expect(resolvedInherit.effectiveRequest.auth).toEqual({ type: 'bearer', tokenSecretId: 'tok-1' })
    expect(resolvedInherit.inheritedAuth?.sourceName).toBe('Root')

    const resolvedOptOut = resolveEffectiveRequest(optOutReq, [col])
    expect(resolvedOptOut.effectiveRequest.auth).toEqual({ type: 'none' })
  })
})

describe('response line diff', () => {
  it('computes additions, removals, and unchanged lines accurately', () => {
    const before = '{\n  "status": "pending",\n  "count": 1\n}'
    const after = '{\n  "status": "paid",\n  "count": 1,\n  "paidAt": "2026-01-01"\n}'

    const diff = computeLineDiff(before, after)
    expect(diff.added).toBeGreaterThan(0)
    expect(diff.removed).toBeGreaterThan(0)
    expect(diff.unchanged).toBeGreaterThan(0)
    expect(diff.lines.some((line) => line.type === 'remove' && line.text.includes('"pending"'))).toBe(true)
    expect(diff.lines.some((line) => line.type === 'add' && line.text.includes('"paid"'))).toBe(true)
    expect(diff.lines.some((line) => line.type === 'add' && line.text.includes('"paidAt"'))).toBe(true)
  })

  it('reports zero changes for identical payloads', () => {
    const diff = computeLineDiff('a\nb\nc', 'a\nb\nc')
    expect(diff.added).toBe(0)
    expect(diff.removed).toBe(0)
    expect(diff.unchanged).toBe(3)
  })
})

describe('session CookieJar', () => {
  it('captures Set-Cookie headers, scopes by domain/path/secure, deletes on Max-Age=0, and clears', () => {
    const jar = new CookieJar()
    const baseUrl = new URL('https://api.example.com/v1/auth/login')

    jar.captureSetCookieHeaders(baseUrl, [
      'sid=abc123; Path=/; HttpOnly; Secure',
      'prefs=dark; Path=/v1/auth'
    ])

    expect(jar.listCookies()).toHaveLength(2)
    expect(jar.getCookieHeader(new URL('https://api.example.com/v1/auth/me'))).toBe('prefs=dark; sid=abc123')
    // Secure cookie must not be sent over plain HTTP
    expect(jar.getCookieHeader(new URL('http://api.example.com/v1/auth/me'))).toBe('prefs=dark')
    // Path-scoped cookie must not leak outside /v1/auth
    expect(jar.getCookieHeader(new URL('https://api.example.com/v2/orders'))).toBe('sid=abc123')

    // Max-Age=0 removes the cookie
    jar.captureSetCookieHeaders(baseUrl, ['sid=; Path=/; Max-Age=0'])
    expect(jar.getCookieHeader(new URL('https://api.example.com/v2/orders'))).toBe('')

    jar.clear()
    expect(jar.listCookies()).toHaveLength(0)
  })
})
