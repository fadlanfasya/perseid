import { useMemo, useState, type ReactNode } from 'react'
import type { ResponseSummary } from '../../shared/domain'
import type { ScriptExecutionSummary, ScriptPhaseResult } from '../../shared/ipc'
import { buildSetVariableScript, extractJsonPaths } from '../../shared/json-paths'
import { computeLineDiff } from '../../shared/text-diff'
import { HighlightedCode } from './CodeHighlight'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatBody(body: string): string {
  try {
    return JSON.stringify(JSON.parse(body), null, 2)
  } catch {
    return body
  }
}

function getHeaderCaseInsensitive(headers: Record<string, string> | null | undefined, name: string): string {
  if (!headers) return ''
  const lower = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value
  }
  return ''
}

function renderSearchHighlightedBody(body: string, query: string): { nodes: ReactNode[]; count: number } {
  const needle = query.trim()
  if (!needle) return { nodes: [body], count: 0 }

  const lowerBody = body.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const nodes: ReactNode[] = []
  let index = 0
  let count = 0

  while (index < body.length) {
    const found = lowerBody.indexOf(lowerNeedle, index)
    if (found < 0) {
      nodes.push(body.slice(index))
      break
    }
    if (found > index) {
      nodes.push(body.slice(index, found))
    }
    nodes.push(
      <mark className="response-search-match" key={found}>
        {body.slice(found, found + needle.length)}
      </mark>
    )
    count++
    index = found + needle.length
  }

  return { nodes, count }
}

function ScriptPhaseView({ phase }: { phase: ScriptPhaseResult }) {
  const title = phase.phase === 'preRequest' ? 'Pre-request script' : 'Post-response script'
  return (
    <div className="script-phase-block">
      <div className="script-phase-heading">
        <strong>{title}</strong>
        <span className="script-phase-time">{phase.durationMs.toFixed(0)} ms</span>
      </div>
      {phase.error && (
        <div className="response-error" role="alert">Error: {phase.error}</div>
      )}
      {phase.changes.length > 0 && (
        <div className="script-section">
          <strong>Environment updates</strong>
          {phase.changes.map((change, index) => (
            <div className="script-change-row" key={`${change.key}-${index}`}>
              <span className={change.action === 'set' ? 'check-passed' : 'check-failed'}>
                {change.action === 'set' ? 'SET' : 'UNSET'}
              </span>
              <code>{change.key}</code>
              <span>
                {change.action === 'unset'
                  ? 'Removed'
                  : change.secret
                    ? 'Encrypted secret (••••••••)'
                    : change.valuePreview ?? ''}
              </span>
            </div>
          ))}
        </div>
      )}
      {phase.logs.length > 0 && (
        <div className="script-section">
          <strong>Console</strong>
          {phase.logs.map((entry, index) => (
            <div className="script-log-row" key={`${index}-${entry.level}`}>
              <span className={entry.level === 'error' ? 'check-failed' : 'script-log-level'}>
                {entry.level}
              </span>
              <code>{entry.message}</code>
            </div>
          ))}
        </div>
      )}
      {!phase.error && phase.changes.length === 0 && phase.logs.length === 0 && (
        <p className="script-empty-note">Ran with no variable updates or console output.</p>
      )}
    </div>
  )
}

interface ResponseViewerProps {
  response: ResponseSummary | null
  previousResponse?: ResponseSummary | null
  scriptResult?: ScriptExecutionSummary
  onInsertPostScript?: (code: string, label: string) => void
}

type ResponseTabId = 'body' | 'preview' | 'paths' | 'diff' | 'headers' | 'scripts'

export function ResponseViewer({ response, previousResponse, scriptResult, onInsertPostScript }: ResponseViewerProps) {
  const [tab, setTab] = useState<ResponseTabId>('body')
  const [copied, setCopied] = useState(false)
  const [bodySearch, setBodySearch] = useState('')
  const [pathFilter, setPathFilter] = useState('')
  const [copiedPathAction, setCopiedPathAction] = useState<string | null>(null)

  const scriptPhases = [scriptResult?.preRequest, scriptResult?.postResponse].filter(
    (phase): phase is ScriptPhaseResult => Boolean(phase)
  )
  const hasScripts = scriptPhases.length > 0
  const scriptChangeCount = scriptPhases.reduce((sum, phase) => sum + phase.changes.length + phase.logs.length, 0)
  const hasScriptError = scriptPhases.some((phase) => Boolean(phase.error))

  const formattedBody = useMemo(
    () => (response?.bodyPreview ? formatBody(response.bodyPreview) : ''),
    [response?.bodyPreview]
  )
  const formattedPrevBody = useMemo(
    () => (previousResponse?.bodyPreview ? formatBody(previousResponse.bodyPreview) : ''),
    [previousResponse?.bodyPreview]
  )
  const contentType = useMemo(
    () => (response ? getHeaderCaseInsensitive(response.headers, 'content-type').toLowerCase() : ''),
    [response]
  )
  const isHtmlPreview = contentType.includes('text/html') && Boolean(response?.bodyPreview)
  const isImagePreview = Boolean(response?.bodyDataUrl)
  const hasPreview = isHtmlPreview || isImagePreview

  const jsonPaths = useMemo(
    () => (response?.bodyPreview ? extractJsonPaths(response.bodyPreview) : []),
    [response?.bodyPreview]
  )
  const hasJsonPaths = jsonPaths.length > 0
  const filteredPaths = useMemo(() => {
    const term = pathFilter.trim().toLowerCase()
    if (!term) return jsonPaths
    return jsonPaths.filter(
      (entry) =>
        entry.path.toLowerCase().includes(term) ||
        entry.valuePreview.toLowerCase().includes(term)
    )
  }, [jsonPaths, pathFilter])

  const hasDiff = Boolean(previousResponse && response && !response.error)
  const diffResult = useMemo(
    () => (hasDiff ? computeLineDiff(formattedPrevBody, formattedBody) : null),
    [hasDiff, formattedPrevBody, formattedBody]
  )

  const searchResult = useMemo(
    () => (bodySearch.trim() ? renderSearchHighlightedBody(formattedBody, bodySearch) : null),
    [formattedBody, bodySearch]
  )

  if (!response) {
    return (
      <section className="response-panel response-empty">
        <div className="response-panel-heading">
          <strong>Response</strong>
          <span className="response-waiting">Idle</span>
        </div>
        <div className="response-empty-body">
          <p>Send the request to inspect its status, latency, headers, and formatted payload.</p>
        </div>
      </section>
    )
  }

  const safeHeaders = response.headers ?? {}
  const headerEntries = Object.entries(safeHeaders)
  const successful = response.status !== undefined && response.status >= 200 && response.status < 400
  const tabOrder: ResponseTabId[] = [
    'body',
    ...(hasPreview ? (['preview'] as const) : []),
    ...(hasJsonPaths ? (['paths'] as const) : []),
    ...(hasDiff ? (['diff'] as const) : []),
    'headers',
    ...(hasScripts ? (['scripts'] as const) : [])
  ]
  const activeTab: ResponseTabId = tabOrder.includes(tab) ? tab : 'body'

  function copyBody() {
    if (!formattedBody || typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(formattedBody).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }

  function copyText(text: string, token: string) {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedPathAction(token)
      window.setTimeout(() => setCopiedPathAction((cur) => (cur === token ? null : cur)), 1400)
    })
  }

  return (
    <section className="response-panel">
      <div className="response-panel-heading">
        <strong>Response</strong>
        <div className="response-meta">
          {response.status !== undefined && (
            <span className={`response-status ${successful ? 'ok' : 'bad'}`}>
              {response.status} {successful ? 'OK' : 'ERR'}
            </span>
          )}
          <span className="response-metric">{response.durationMs.toFixed(0)} ms</span>
          <span className="response-metric">{formatBytes(response.sizeBytes)}</span>
          {response.truncated && <span className="response-truncated">5 MB cap</span>}
        </div>
      </div>
      <div className="response-tabs">
        <div
          className="response-tabs-group"
          role="tablist"
          aria-label="Response details"
          onKeyDown={(event) => {
            const index = tabOrder.indexOf(activeTab)
            if (event.key === 'ArrowRight') {
              event.preventDefault()
              setTab(tabOrder[(index + 1) % tabOrder.length])
            } else if (event.key === 'ArrowLeft') {
              event.preventDefault()
              setTab(tabOrder[(index - 1 + tabOrder.length) % tabOrder.length])
            }
          }}
        >
          <button
            type="button"
            role="tab"
            id="res-tab-body"
            aria-selected={activeTab === 'body'}
            aria-controls="res-tabpanel"
            className={activeTab === 'body' ? 'active' : ''}
            onClick={() => setTab('body')}
          >
            Body
          </button>
          {hasPreview && (
            <button
              type="button"
              role="tab"
              id="res-tab-preview"
              aria-selected={activeTab === 'preview'}
              aria-controls="res-tabpanel"
              className={activeTab === 'preview' ? 'active' : ''}
              onClick={() => setTab('preview')}
            >
              Preview
            </button>
          )}
          {hasJsonPaths && (
            <button
              type="button"
              role="tab"
              id="res-tab-paths"
              aria-selected={activeTab === 'paths'}
              aria-controls="res-tabpanel"
              className={activeTab === 'paths' ? 'active' : ''}
              onClick={() => setTab('paths')}
            >
              JSON Paths <span className="tab-count">{jsonPaths.length}</span>
            </button>
          )}
          {hasDiff && diffResult && (
            <button
              type="button"
              role="tab"
              id="res-tab-diff"
              aria-selected={activeTab === 'diff'}
              aria-controls="res-tabpanel"
              className={activeTab === 'diff' ? 'active' : ''}
              onClick={() => setTab('diff')}
            >
              Diff <span className="tab-count">{diffResult.added + diffResult.removed}</span>
            </button>
          )}
          <button
            type="button"
            role="tab"
            id="res-tab-headers"
            aria-selected={activeTab === 'headers'}
            aria-controls="res-tabpanel"
            className={activeTab === 'headers' ? 'active' : ''}
            onClick={() => setTab('headers')}
          >
            Headers <span className="tab-count">{headerEntries.length}</span>
          </button>
          {hasScripts && (
            <button
              type="button"
              role="tab"
              id="res-tab-scripts"
              aria-selected={activeTab === 'scripts'}
              aria-controls="res-tabpanel"
              className={activeTab === 'scripts' ? 'active' : ''}
              onClick={() => setTab('scripts')}
            >
              Scripts <span className="tab-count">{hasScriptError ? '!' : scriptChangeCount}</span>
            </button>
          )}
        </div>
        {activeTab === 'body' && formattedBody && (
          <div className="response-body-tools">
            <input
              className="response-search-input"
              aria-label="Search response body"
              placeholder="Search body…"
              value={bodySearch}
              onChange={(event) => setBodySearch(event.target.value)}
            />
            {searchResult && (
              <span className="response-search-count" role="status">
                {searchResult.count} {searchResult.count === 1 ? 'match' : 'matches'}
              </span>
            )}
            <button type="button" className="button button-small button-secondary copy-body-button" onClick={copyBody}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        )}
      </div>
      <div className="response-tabpanel" role="tabpanel" id="res-tabpanel" aria-labelledby={`res-tab-${activeTab}`}>
        {activeTab === 'scripts' ? (
          <div className="script-output-pane">
            {scriptPhases.map((phase) => <ScriptPhaseView key={phase.phase} phase={phase} />)}
          </div>
        ) : response.error ? (
          <div className="response-error" role="alert">Error: {response.error}</div>
        ) : activeTab === 'body' ? (
          formattedBody ? (
            searchResult ? (
              <pre className="response-body response-body-search"><code>{searchResult.nodes}</code></pre>
            ) : (
              <HighlightedCode className="response-body" value={formattedBody} />
            )
          ) : (
            <div className="response-blank">The response has no body.</div>
          )
        ) : activeTab === 'preview' ? (
          <div className="response-preview-pane">
            {isImagePreview && response.bodyDataUrl ? (
              <div className="response-image-wrap">
                <img className="response-image-preview" src={response.bodyDataUrl} alt="Response preview" />
              </div>
            ) : isHtmlPreview ? (
              <iframe
                className="response-html-frame"
                title="HTML response preview"
                sandbox=""
                srcDoc={response.bodyPreview}
              />
            ) : (
              <div className="response-blank">Preview unavailable for this content type.</div>
            )}
          </div>
        ) : activeTab === 'diff' && diffResult ? (
          <div className="response-diff-pane">
            <div className="response-diff-summary">
              <span className="diff-stat-add">+{diffResult.added} added</span>
              <span className="diff-stat-remove">-{diffResult.removed} removed</span>
              <span>{diffResult.unchanged} unchanged</span>
              {diffResult.truncated && <small>Showing first 600 lines</small>}
            </div>
            {diffResult.added === 0 && diffResult.removed === 0 ? (
              <div className="response-blank">Identical to the previous response.</div>
            ) : (
              <div className="response-diff-lines" role="region" aria-label="Response diff">
                {diffResult.lines.map((line, index) => (
                  <div className={`diff-line is-${line.type}`} key={index}>
                    <span className="diff-gutter">{line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}</span>
                    <code>{line.text || ' '}</code>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : activeTab === 'paths' ? (
          <div className="json-paths-pane">
            <div className="json-paths-toolbar">
              <input
                aria-label="Filter JSON paths"
                placeholder="Filter paths (e.g. data.orderId, jwt)…"
                value={pathFilter}
                onChange={(event) => setPathFilter(event.target.value)}
              />
            </div>
            <div className="json-paths-list">
              {filteredPaths.length === 0 ? (
                <div className="response-blank">No JSON paths match "{pathFilter}".</div>
              ) : filteredPaths.map((entry) => {
                const pathKey = `path:${entry.path}`
                const scriptKey = `script:${entry.path}`
                const scriptCode = buildSetVariableScript(entry.path, {
                  variableName: entry.suggestedVarName,
                  secret: entry.suggestedSecret
                })
                return (
                  <div className="json-path-row" key={entry.path}>
                    <div className="json-path-info">
                      <code>{entry.path}</code>
                      <span className="json-path-value" title={entry.valuePreview}>{entry.valuePreview}</span>
                    </div>
                    <div className="json-path-actions">
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        title="Copy dot-path for sequence extractions or assertions"
                        onClick={() => copyText(entry.path, pathKey)}
                      >
                        {copiedPathAction === pathKey ? 'Copied' : 'Copy path'}
                      </button>
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        title={`Copy post-response script to save {{${entry.suggestedVarName}}}`}
                        onClick={() => copyText(scriptCode, scriptKey)}
                      >
                        {copiedPathAction === scriptKey ? 'Copied' : 'Copy script'}
                      </button>
                      {onInsertPostScript && (
                        <button
                          type="button"
                          className="button button-small"
                          title={`Append post-response script to save {{${entry.suggestedVarName}}}`}
                          onClick={() => onInsertPostScript(scriptCode, entry.suggestedVarName)}
                        >
                          + Save var
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ) : (
          <div className="response-headers">
            {headerEntries.length === 0 ? (
              <div className="response-blank">No response headers.</div>
            ) : headerEntries.map(([key, value]) => (
              <div className="response-header-row" key={key}>
                <code>{key}</code>
                <span>{value}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
