import { useMemo, useState } from 'react'
import { generateCodeSnippet } from '../../shared/code-snippets'
import type { Collection, CollectionFolder, Environment, RequestDefinition } from '../../shared/domain'
import { exportCollectionDocsAsMarkdown } from '../../shared/report-export'

interface DocEndpoint {
  request: RequestDefinition
  collectionId: string
  collectionName: string
  folderPath: string[]
}

function collectEndpoints(collection: Collection): DocEndpoint[] {
  const results: DocEndpoint[] = []
  for (const request of collection.requests) {
    results.push({ request, collectionId: collection.id, collectionName: collection.name, folderPath: [] })
  }
  function walk(folders: CollectionFolder[], trail: string[]) {
    for (const folder of folders) {
      const nextTrail = [...trail, folder.name]
      for (const request of folder.requests) {
        results.push({
          request,
          collectionId: collection.id,
          collectionName: collection.name,
          folderPath: nextTrail
        })
      }
      walk(folder.folders, nextTrail)
    }
  }
  walk(collection.folders, [])
  return results
}

function triggerDownload(filename: string, content: string) {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

interface DocsViewProps {
  collections: Collection[]
  activeEnvironment?: Environment
  onOpenRequest: (requestId: string) => void
}

export function DocsView({ collections, activeEnvironment, onOpenRequest }: DocsViewProps) {
  const [selectedCollectionId, setSelectedCollectionId] = useState<string>(collections[0]?.id ?? '')
  const [search, setSearch] = useState('')
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const activeCollection =
    collections.find((c) => c.id === selectedCollectionId) ?? collections[0] ?? null

  const allEndpoints = useMemo(
    () => (activeCollection ? collectEndpoints(activeCollection) : []),
    [activeCollection]
  )

  const filteredEndpoints = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return allEndpoints
    return allEndpoints.filter((item) => {
      const r = item.request
      return [r.name, r.method, r.url, r.description, item.folderPath.join(' / ')]
        .some((value) => String(value ?? '').toLowerCase().includes(term))
    })
  }, [allEndpoints, search])

  function copyCurl(request: RequestDefinition) {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    const snippet = generateCodeSnippet(request, 'curl', { environment: activeEnvironment })
    void navigator.clipboard.writeText(snippet.code).then(() => {
      setCopiedId(request.id)
      window.setTimeout(() => setCopiedId((cur) => (cur === request.id ? null : cur)), 1400)
    })
  }

  return (
    <div className="history-grid docs-grid">
      <section className="collection-panel">
        <div className="panel-heading">
          <div><h2>API Docs <span className="count-badge">{collections.length}</span></h2></div>
        </div>
        <div className="history-search">
          <input
            aria-label="Search API documentation"
            placeholder="Search endpoints…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <div className="history-list">
          {collections.length === 0 ? (
            <div className="empty-state compact">
              <strong>No collections yet</strong>
              <p>Create or import a collection to browse local API documentation.</p>
            </div>
          ) : collections.map((collection) => {
            const count = collectEndpoints(collection).length
            const isSelected = activeCollection?.id === collection.id
            return (
              <button
                type="button"
                key={collection.id}
                className={`history-row ${isSelected ? 'selected' : ''}`}
                onClick={() => setSelectedCollectionId(collection.id)}
              >
                <div className="history-row-top">
                  <strong>{collection.name}</strong>
                  <span className="history-status">{count}</span>
                </div>
                {collection.description && <span className="history-url">{collection.description}</span>}
              </button>
            )
          })}
        </div>
      </section>

      <section className="history-detail editor-panel">
        {!activeCollection ? (
          <div className="empty-state">
            <h2>Local API documentation</h2>
            <p>Import an OpenAPI spec, Postman collection, or cURL commands to browse endpoints here.</p>
          </div>
        ) : (
          <div className="docs-content">
            <header className="report-detail-header">
              <div>
                <h2>{activeCollection.name}</h2>
                <p>
                  {allEndpoints.length} {allEndpoints.length === 1 ? 'endpoint' : 'endpoints'}
                  {activeCollection.description ? ` — ${activeCollection.description}` : ''}
                </p>
              </div>
              <button
                type="button"
                className="button button-small button-secondary"
                onClick={() => {
                  const slug = activeCollection.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'api-docs'
                  triggerDownload(`${slug}-docs.md`, exportCollectionDocsAsMarkdown(activeCollection))
                }}
              >
                Export Markdown
              </button>
            </header>

            {filteredEndpoints.length === 0 ? (
              <div className="empty-state compact">
                <strong>{allEndpoints.length === 0 ? 'No requests in this collection' : 'No matching endpoints'}</strong>
                <p>{allEndpoints.length === 0 ? 'Add requests in Collections to document them here.' : `No endpoints match "${search}".`}</p>
              </div>
            ) : (
              <div className="docs-endpoint-list">
                {filteredEndpoints.map(({ request, folderPath }) => {
                  const enabledQuery = request.query.filter((q) => q.enabled && q.key.trim())
                  const enabledHeaders = request.headers.filter((h) => h.enabled && h.key.trim())
                  const curlPreview = generateCodeSnippet(request, 'curl', { environment: activeEnvironment }).code

                  return (
                    <article className="docs-endpoint-card" key={request.id}>
                      <div className="docs-endpoint-head">
                        <div className="docs-endpoint-title">
                          <span className={`method-badge method-${request.method.toLowerCase()}`}>{request.method}</span>
                          <div>
                            <h3>{request.name}</h3>
                            {folderPath.length > 0 && <small className="docs-breadcrumb">{folderPath.join(' / ')}</small>}
                          </div>
                        </div>
                        <div className="button-row">
                          <button
                            type="button"
                            className="button button-small button-secondary"
                            onClick={() => copyCurl(request)}
                          >
                            {copiedId === request.id ? 'Copied cURL' : 'Copy cURL'}
                          </button>
                          <button
                            type="button"
                            className="button button-small"
                            onClick={() => onOpenRequest(request.id)}
                          >
                            Open in Editor
                          </button>
                        </div>
                      </div>

                      <div className="docs-endpoint-url">
                        <code>{request.url || '/'}</code>
                      </div>

                      {request.description?.trim() && (
                        <p className="docs-endpoint-desc">{request.description}</p>
                      )}

                      {request.auth.type !== 'none' && (
                        <div className="docs-section">
                          <strong>Authentication</strong>
                          <span className="docs-pill">{request.auth.type} (encrypted secret)</span>
                        </div>
                      )}

                      {enabledQuery.length > 0 && (
                        <div className="docs-section">
                          <strong>Query parameters</strong>
                          <div className="docs-kv-table">
                            {enabledQuery.map((param) => (
                              <div className="docs-kv-row" key={param.id}>
                                <code>{param.key}</code>
                                <span>{param.value || '—'}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {enabledHeaders.length > 0 && (
                        <div className="docs-section">
                          <strong>Headers</strong>
                          <div className="docs-kv-table">
                            {enabledHeaders.map((header) => (
                              <div className="docs-kv-row" key={header.id}>
                                <code>{header.key}</code>
                                <span>{header.value || '—'}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}

                      {request.body.type === 'raw' && request.body.content.trim() && (
                        <div className="docs-section">
                          <strong>Body ({request.body.format.toUpperCase()})</strong>
                          <pre className="code-snippet-pre"><code>{request.body.content}</code></pre>
                        </div>
                      )}

                      {(request.examples?.length ?? 0) > 0 && (
                        <div className="docs-section">
                          <strong>Response examples ({request.examples!.length})</strong>
                          <div className="docs-examples-list">
                            {request.examples!.map((ex) => {
                              const isOk = ex.status >= 200 && ex.status < 400
                              return (
                                <details className="docs-example-card" key={ex.id} open={request.examples!.length === 1}>
                                  <summary>
                                    <span className={`response-status ${isOk ? 'ok' : 'bad'}`}>{ex.status}</span>
                                    <span>{ex.name || `HTTP ${ex.status}`}</span>
                                  </summary>
                                  {ex.body.trim() ? (
                                    <pre className="code-snippet-pre"><code>{ex.body}</code></pre>
                                  ) : (
                                    <p className="docs-example-empty">Empty body</p>
                                  )}
                                </details>
                              )
                            })}
                          </div>
                        </div>
                      )}

                      <details className="docs-curl-details">
                        <summary>Example cURL</summary>
                        <pre className="code-snippet-pre"><code>{curlPreview}</code></pre>
                      </details>
                    </article>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  )
}
