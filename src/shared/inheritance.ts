import type { AuthConfig, Collection, CollectionFolder, KeyValue, RequestDefinition } from './domain'

export interface InheritedHeaderEntry {
  sourceName: string
  key: string
  value: string
  overridden: boolean
}

export interface ResolvedInheritance {
  effectiveRequest: RequestDefinition
  inheritedAuth?: { auth: AuthConfig; sourceName: string }
  inheritedHeaders: InheritedHeaderEntry[]
}

interface AncestorNode {
  name: string
  auth?: AuthConfig
  headers?: KeyValue[]
}

function findAncestorsInFolder(
  folder: CollectionFolder,
  requestId: string,
  trail: AncestorNode[]
): AncestorNode[] | null {
  const nextTrail = [...trail, { name: folder.name, auth: folder.auth, headers: folder.headers }]
  if (folder.requests.some((req) => req.id === requestId)) {
    return nextTrail
  }
  for (const child of folder.folders) {
    const found = findAncestorsInFolder(child, requestId, nextTrail)
    if (found) return found
  }
  return null
}

export function findRequestAncestors(collections: Collection[], requestId: string): AncestorNode[] {
  for (const collection of collections) {
    const baseTrail: AncestorNode[] = [{ name: collection.name, auth: collection.auth, headers: collection.headers }]
    if (collection.requests.some((req) => req.id === requestId)) {
      return baseTrail
    }
    for (const folder of collection.folders) {
      const found = findAncestorsInFolder(folder, requestId, baseTrail)
      if (found) return found
    }
  }
  return []
}

export function resolveEffectiveRequest(
  request: RequestDefinition,
  collections: Collection[]
): ResolvedInheritance {
  const ancestors = findRequestAncestors(collections, request.id)
  if (ancestors.length === 0) {
    return {
      effectiveRequest: request.auth.type === 'inherit' ? { ...request, auth: { type: 'none' } } : request,
      inheritedHeaders: []
    }
  }

  // Resolve inherited auth: nearest ancestor (folder -> collection) with an explicit non-none, non-inherit auth.
  let inheritedAuth: { auth: AuthConfig; sourceName: string } | undefined
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const candidate = ancestors[i].auth
    if (candidate && candidate.type !== 'none' && candidate.type !== 'inherit') {
      inheritedAuth = { auth: candidate, sourceName: ancestors[i].name }
      break
    }
  }

  // Merge headers from outer (collection) -> inner (folders) -> request.
  const requestEnabledKeys = new Set(
    request.headers
      .filter((h) => h.enabled && h.key.trim())
      .map((h) => h.key.trim().toLowerCase())
  )

  const mergedAncestorByKey = new Map<string, { header: KeyValue; sourceName: string }>()
  for (const ancestor of ancestors) {
    for (const header of ancestor.headers ?? []) {
      if (!header.enabled || !header.key.trim()) continue
      mergedAncestorByKey.set(header.key.trim().toLowerCase(), {
        header,
        sourceName: ancestor.name
      })
    }
  }

  const inheritedHeaders: InheritedHeaderEntry[] = []
  const prependedHeaders: KeyValue[] = []
  for (const [lowerKey, entry] of mergedAncestorByKey.entries()) {
    const overridden = requestEnabledKeys.has(lowerKey)
    inheritedHeaders.push({
      sourceName: entry.sourceName,
      key: entry.header.key.trim(),
      value: entry.header.value,
      overridden
    })
    if (!overridden) {
      prependedHeaders.push({ ...entry.header })
    }
  }

  const effectiveAuth: AuthConfig =
    request.auth.type === 'inherit'
      ? (inheritedAuth?.auth ?? { type: 'none' })
      : request.auth

  const effectiveRequest: RequestDefinition = {
    ...request,
    auth: effectiveAuth,
    headers: [...prependedHeaders, ...request.headers]
  }

  return {
    effectiveRequest,
    ...(inheritedAuth ? { inheritedAuth } : {}),
    inheritedHeaders
  }
}
