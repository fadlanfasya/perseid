import type { CookieEntry } from '../shared/domain'

interface StoredCookie {
  name: string
  value: string
  domain: string
  hostOnly: boolean
  path: string
  secure: boolean
  httpOnly: boolean
  expiresAtMs?: number
}

function defaultPathForUrl(url: URL): string {
  const pathname = url.pathname || '/'
  if (!pathname.startsWith('/') || pathname === '/') return '/'
  const lastSlash = pathname.lastIndexOf('/')
  return lastSlash <= 0 ? '/' : pathname.slice(0, lastSlash)
}

function domainMatches(requestHost: string, cookie: StoredCookie): boolean {
  const host = requestHost.toLowerCase()
  const domain = cookie.domain.toLowerCase()
  if (cookie.hostOnly) return host === domain
  return host === domain || host.endsWith(`.${domain}`)
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true
  if (requestPath.startsWith(cookiePath)) {
    return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/'
  }
  return false
}

export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>()

  private keyFor(domain: string, path: string, name: string): string {
    return `${domain.toLowerCase()}|${path}|${name}`
  }

  private pruneExpired(now = Date.now()): void {
    for (const [key, cookie] of this.cookies.entries()) {
      if (cookie.expiresAtMs !== undefined && cookie.expiresAtMs <= now) {
        this.cookies.delete(key)
      }
    }
  }

  captureSetCookieHeaders(url: URL, rawHeaders: string[]): void {
    const now = Date.now()
    for (const raw of rawHeaders) {
      const parts = raw.split(';').map((part) => part.trim()).filter(Boolean)
      if (parts.length === 0) continue
      const eqIdx = parts[0].indexOf('=')
      if (eqIdx <= 0) continue

      const name = parts[0].slice(0, eqIdx).trim()
      const value = parts[0].slice(eqIdx + 1).trim()
      if (!name) continue

      let domain = url.hostname.toLowerCase()
      let hostOnly = true
      let path = defaultPathForUrl(url)
      let secure = false
      let httpOnly = false
      let expiresAtMs: number | undefined

      for (let i = 1; i < parts.length; i += 1) {
        const attr = parts[i]
        const attrEq = attr.indexOf('=')
        const attrName = (attrEq >= 0 ? attr.slice(0, attrEq) : attr).trim().toLowerCase()
        const attrVal = attrEq >= 0 ? attr.slice(attrEq + 1).trim() : ''

        if (attrName === 'domain' && attrVal) {
          const normalized = attrVal.replace(/^\.+/, '').toLowerCase()
          if (normalized && (url.hostname.toLowerCase() === normalized || url.hostname.toLowerCase().endsWith(`.${normalized}`))) {
            domain = normalized
            hostOnly = false
          }
        } else if (attrName === 'path' && attrVal.startsWith('/')) {
          path = attrVal
        } else if (attrName === 'secure') {
          secure = true
        } else if (attrName === 'httponly') {
          httpOnly = true
        } else if (attrName === 'max-age') {
          const seconds = Number(attrVal)
          if (Number.isFinite(seconds)) {
            expiresAtMs = seconds <= 0 ? 0 : now + seconds * 1000
          }
        } else if (attrName === 'expires' && expiresAtMs === undefined) {
          const parsed = Date.parse(attrVal)
          if (!Number.isNaN(parsed)) {
            expiresAtMs = parsed
          }
        }
      }

      const key = this.keyFor(domain, path, name)
      if (expiresAtMs !== undefined && expiresAtMs <= now) {
        this.cookies.delete(key)
      } else {
        this.cookies.set(key, {
          name,
          value,
          domain,
          hostOnly,
          path,
          secure,
          httpOnly,
          expiresAtMs
        })
      }
    }
  }

  captureFromFetchHeaders(url: URL, headers: Headers): void {
    const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie
    if (typeof getSetCookie === 'function') {
      const list = getSetCookie.call(headers)
      if (list.length > 0) this.captureSetCookieHeaders(url, list)
      return
    }
    const single = headers.get('set-cookie')
    if (single) {
      this.captureSetCookieHeaders(url, [single])
    }
  }

  getCookieHeader(url: URL): string {
    const now = Date.now()
    this.pruneExpired(now)
    const isHttps = url.protocol === 'https:'
    const reqPath = url.pathname || '/'
    const matched: StoredCookie[] = []

    for (const cookie of this.cookies.values()) {
      if (cookie.secure && !isHttps) continue
      if (!domainMatches(url.hostname, cookie)) continue
      if (!pathMatches(reqPath, cookie.path)) continue
      matched.push(cookie)
    }

    // RFC 6265: longer paths come first
    matched.sort((a, b) => b.path.length - a.path.length)
    return matched.map((c) => `${c.name}=${c.value}`).join('; ')
  }

  listCookies(): CookieEntry[] {
    this.pruneExpired()
    return [...this.cookies.values()]
      .sort((a, b) => a.domain.localeCompare(b.domain) || a.name.localeCompare(b.name))
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        secure: c.secure,
        httpOnly: c.httpOnly,
        ...(c.expiresAtMs !== undefined ? { expiresAt: new Date(c.expiresAtMs).toISOString() } : {})
      }))
  }

  clear(): void {
    this.cookies.clear()
  }
}
