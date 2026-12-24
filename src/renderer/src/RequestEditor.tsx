import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { generateCodeSnippet, SNIPPET_LANGUAGES, type SnippetLanguage } from '../../shared/code-snippets'
import { isCurlCommand, parseCurlCommand } from '../../shared/curl'
import type {
  AuthConfig,
  Collection,
  Environment,
  FileEncodingMode,
  KeyValue,
  RequestBody,
  RequestDefinition,
  RequestFileBinding,
  ResponseExample,
  ResponseSummary
} from '../../shared/domain'
import { resolveEffectiveRequest } from '../../shared/inheritance'
import type { ExecuteRequestResult, ScriptExecutionSummary } from '../../shared/ipc'
import { normalizeHttpUrl } from '../../shared/url'
import { HighlightedTextarea } from './CodeHighlight'
import { createDefaultOAuth2Auth, OAuth2AuthEditor } from './OAuth2AuthEditor'
import { ResponseViewer } from './ResponseViewer'
import { VariableInput, type UpdateVariableFn } from './VariablePopover'
import { createId } from './workspace-utils'

type RequestTab = 'params' | 'headers' | 'auth' | 'body' | 'scripts' | 'examples' | 'code'
type ScriptPhaseTab = 'postResponse' | 'preRequest'

const POST_RESPONSE_SNIPPETS: { label: string; code: string }[] = [
  {
    label: 'Save JWT (data.jwt)',
    code: [
      'const body = pm.response.json();',
      'const jwt = body?.data?.jwt ?? body?.jwt;',
      'if (jwt) {',
      '  pm.environment.setSecret("jwt", jwt);',
      '}'
    ].join('\n')
  },
  {
    label: 'Save Bearer token',
    code: [
      'const data = pm.response.json();',
      'const token = data.token ?? data.access_token ?? data.accessToken ?? data.data?.token;',
      'if (token) {',
      '  pm.environment.setSecret("bearerToken", token);',
      '}'
    ].join('\n')
  },
  {
    label: 'Save auth header',
    code: [
      'const header = pm.response.headers.get("authorization");',
      'if (header) {',
      '  pm.environment.setSecret("bearerToken", header.replace(/^Bearer\\s+/i, ""));',
      '}'
    ].join('\n')
  },
  {
    label: 'Save JSON variable',
    code: [
      'const data = pm.response.json();',
      'if (data.id !== undefined) {',
      '  pm.environment.set("itemId", data.id);',
      '}'
    ].join('\n')
  }
]

const PRE_REQUEST_SNIPPETS: { label: string; code: string }[] = [
  {
    label: 'Set timestamp',
    code: 'pm.environment.set("timestamp", String(Date.now()));'
  },
  {
    label: 'Set request ID',
    code: 'pm.environment.set("requestId", `req_${Date.now()}`);'
  }
]

interface RequestEditorProps {
  request: RequestDefinition
  collections?: Collection[]
  environment?: Environment
  isActive?: boolean
  onChange: (mutator: (request: RequestDefinition) => void) => void
  onSend: (request: RequestDefinition, runId: string) => Promise<ExecuteRequestResult>
  onCancel: (runId: string) => void
  onUpdateVariable?: UpdateVariableFn
  onNotify?: (message: string) => void
  onDuplicate: () => void
  onDelete: () => void
}

interface KeyValueEditorProps {
  title: string
  fields: KeyValue[]
  emptyText: string
  onChange: (fields: KeyValue[]) => void
  environment?: Environment
  onUpdateVariable?: UpdateVariableFn
}

function KeyValueEditor({
  title,
  fields,
  emptyText,
  onChange,
  environment,
  onUpdateVariable
}: KeyValueEditorProps) {
  function update(index: number, changes: Partial<KeyValue>) {
    onChange(fields.map((field, fieldIndex) => fieldIndex === index ? { ...field, ...changes } : field))
  }

  return (
    <div className="key-value-editor">
      <div className="key-value-heading">
        <span>{title}</span>
        <button
          type="button"
          className="button button-small button-secondary"
          onClick={() => onChange([...fields, { id: createId(), key: '', value: '', enabled: true }])}
        >
          + Add row
        </button>
      </div>
      {fields.length === 0 ? (
        <div className="empty-rows">{emptyText}</div>
      ) : (
        <div className="kv-table">
          <div className="kv-table-head">
            <span>On</span>
            <span>Key</span>
            <span>Value</span>
            <span />
          </div>
          {fields.map((field, index) => (
            <div className="key-value-row" key={field.id}>
              <input
                type="checkbox"
                aria-label={`Enable ${field.key || title}`}
                checked={field.enabled}
                onChange={(event) => update(index, { enabled: event.target.checked })}
              />
              <input
                aria-label={`${title} key`}
                placeholder="Key"
                value={field.key}
                onChange={(event) => update(index, { key: event.target.value })}
              />
              <VariableInput
                ariaLabel={`${title} value`}
                placeholder="Value / supports {{variables}}"
                value={field.value}
                environment={environment}
                onUpdateVariable={onUpdateVariable}
                onChange={(nextValue) => update(index, { value: nextValue })}
              />
              <button
                type="button"
                className="icon-button"
                aria-label={`Remove ${field.key || title}`}
                onClick={() => onChange(fields.filter((_, fieldIndex) => fieldIndex !== index))}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function AuthSecretSelect({
  label,
  value,
  secrets,
  onChange
}: {
  label: string
  value: string
  secrets: NonNullable<Environment['variables']>
  onChange: (value: string) => void
}) {
  return (
    <label className="field">
      <span>{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Select an enabled secret</option>
        {secrets.map((secret) => <option value={secret.id} key={secret.id}>{secret.key || 'Unnamed secret'}</option>)}
      </select>
      <small>Manage secret values in the active environment.</small>
    </label>
  )
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : 'Unable to send the request.'
}

function shortFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

function nextFileVariableName(existing: RequestFileBinding[]): string {
  const used = new Set(existing.map((entry) => entry.variable.trim()))
  if (!used.has('fileBase64')) return 'fileBase64'
  let index = 2
  while (used.has(`fileBase64_${index}`)) index += 1
  return `fileBase64_${index}`
}

const WORKBENCH_SPLIT_RATIO_KEY = 'perseid-workbench-split-ratio'
const DEFAULT_SPLIT_RATIO = 52
const MIN_SPLIT_RATIO = 25
const MAX_SPLIT_RATIO = 75

function loadSplitRatio(): number {
  if (typeof window === 'undefined') return DEFAULT_SPLIT_RATIO
  try {
    const raw = Number(window.localStorage.getItem(WORKBENCH_SPLIT_RATIO_KEY))
    if (Number.isFinite(raw) && raw >= MIN_SPLIT_RATIO && raw <= MAX_SPLIT_RATIO) return raw
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_SPLIT_RATIO
}

export function RequestEditor({
  request,
  collections = [],
  environment,
  isActive = true,
  onChange,
  onSend,
  onCancel,
  onUpdateVariable,
  onNotify,
  onDuplicate,
  onDelete
}: RequestEditorProps) {
  const [tab, setTab] = useState<RequestTab>('params')
  const [scriptPhase, setScriptPhase] = useState<ScriptPhaseTab>('postResponse')
  const [snippetLanguage, setSnippetLanguage] = useState<SnippetLanguage>('curl')
  const [resolveSnippetVars, setResolveSnippetVars] = useState(false)
  const [snippetCopied, setSnippetCopied] = useState(false)
  const [layout, setLayout] = useState<'split' | 'stack'>('split')
  const [splitRatio, setSplitRatio] = useState<number>(() => loadSplitRatio())
  const [resizingSplit, setResizingSplit] = useState(false)
  const splitContainerRef = useRef<HTMLDivElement>(null)
  const [response, setResponse] = useState<ResponseSummary | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(WORKBENCH_SPLIT_RATIO_KEY, String(splitRatio))
    } catch {
      // Ignore storage write errors
    }
  }, [splitRatio])
  const [previousResponse, setPreviousResponse] = useState<ResponseSummary | null>(null)
  const [scriptResult, setScriptResult] = useState<ScriptExecutionSummary | undefined>(undefined)
  const [runId, setRunId] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [copiedFileId, setCopiedFileId] = useState<string | null>(null)
  const urlInputRef = useRef<HTMLInputElement>(null)
  const secrets = environment?.variables.filter((variable) => variable.secret && variable.enabled) ?? []
  const scriptCount =
    (request.scripts?.preRequest?.trim() ? 1 : 0) +
    (request.scripts?.postResponse?.trim() ? 1 : 0)
  const inheritance = useMemo(
    () => resolveEffectiveRequest(request, collections),
    [request, collections]
  )
  const codeSnippet = useMemo(
    () =>
      generateCodeSnippet(inheritance.effectiveRequest, snippetLanguage, {
        environment,
        resolveVariables: resolveSnippetVars
      }),
    [inheritance.effectiveRequest, snippetLanguage, environment, resolveSnippetVars]
  )

  function handleUrlPaste(event: React.ClipboardEvent<HTMLInputElement>) {
    const pasted = event.clipboardData.getData('text')
    if (!pasted || !isCurlCommand(pasted)) return
    try {
      const parsed = parseCurlCommand(pasted, { defaultTimeoutMs: request.timeoutMs })
      event.preventDefault()
      edit((draft) => {
        draft.method = parsed.request.method
        draft.url = parsed.request.url
        draft.query = parsed.request.query
        draft.headers = parsed.request.headers
        draft.body = parsed.request.body
        draft.timeoutMs = parsed.request.timeoutMs
        if (!draft.name.trim() || draft.name === 'New request' || draft.name === 'Untitled request') {
          draft.name = parsed.request.name
        }
      })
      const note = parsed.warnings.length > 0 ? ` (${parsed.warnings.length} note${parsed.warnings.length === 1 ? '' : 's'})` : ''
      onNotify?.(`Imported cURL into request (${parsed.request.method} ${parsed.request.url})${note}.`)
    } catch (reason) {
      setLocalError(reason instanceof Error ? `Could not parse cURL: ${reason.message}` : 'Could not parse cURL command.')
    }
  }

  async function copyCodeSnippet() {
    try {
      await navigator.clipboard.writeText(codeSnippet.code)
      setSnippetCopied(true)
      window.setTimeout(() => setSnippetCopied(false), 1600)
    } catch {
      setLocalError('Unable to copy snippet to clipboard.')
    }
  }

  async function pickMultipartFile(index?: number) {
    if (!window.perseid?.pickFile) return
    const result = await window.perseid.pickFile({ title: 'Select file to upload' })
    if (result.cancelled || !result.filePath) return
    const pickedPath = result.filePath
    edit((draft) => {
      if (draft.body.type !== 'multipart') return
      if (index !== undefined && draft.body.fields[index]?.type === 'file') {
        draft.body.fields[index].filePath = pickedPath
      } else {
        const key = draft.body.fields.some((f) => f.key === 'file') ? '' : 'file'
        draft.body.fields.push({
          type: 'file',
          id: createId(),
          key,
          filePath: pickedPath,
          encoding: 'file',
          enabled: true
        })
      }
    })
  }

  async function pickBase64Attachment(bindingId?: string) {
    if (!window.perseid?.pickFile) return
    const result = await window.perseid.pickFile({ title: 'Select file to auto-convert to Base64' })
    if (result.cancelled || !result.filePath) return
    const pickedPath = result.filePath
    edit((draft) => {
      const list = draft.files ?? []
      if (bindingId) {
        const target = list.find((entry) => entry.id === bindingId)
        if (target) target.filePath = pickedPath
        return
      }
      const supportsBodyField =
        (draft.body.type === 'raw' && draft.body.format === 'json') || draft.body.type === 'urlencoded'
      const defaultBodyField = supportsBodyField && !list.some((entry) => entry.bodyField === 'file') ? 'file' : ''
      draft.files = [
        ...list,
        {
          id: createId(),
          enabled: true,
          filePath: pickedPath,
          encoding: 'base64',
          variable: nextFileVariableName(list),
          bodyField: defaultBodyField
        }
      ]
    })
  }

  async function copyFileAsBase64(binding: RequestFileBinding) {
    if (!binding.filePath.trim()) {
      setLocalError('Select a file first before copying Base64.')
      return
    }
    if (!window.perseid?.encodeFile) return
    const res = await window.perseid.encodeFile({
      filePath: binding.filePath.trim(),
      format: binding.encoding
    })
    if (!res.ok || !res.value) {
      setLocalError(res.error ?? 'Unable to convert file to Base64.')
      return
    }
    try {
      await navigator.clipboard.writeText(res.value)
      setCopiedFileId(binding.id)
      onNotify?.(`Copied ${binding.encoding === 'dataUrl' ? 'Data URL' : 'Base64'} for ${res.fileName ?? shortFileName(binding.filePath)} (${res.length?.toLocaleString() ?? res.value.length} chars).`)
      window.setTimeout(() => setCopiedFileId((cur) => (cur === binding.id ? null : cur)), 1800)
    } catch {
      setLocalError('Unable to copy Base64 to clipboard.')
    }
  }

  function appendPostResponseScript(code: string, varName: string) {
    edit((draft) => {
      const existing = draft.scripts?.postResponse ?? ''
      const nextCode = existing.trim() ? `${existing.trimEnd()}\n\n${code}` : code
      draft.scripts = { ...draft.scripts, postResponse: nextCode }
    })
    setTab('scripts')
    setScriptPhase('postResponse')
    onNotify?.(`Added post-response script to save "{{${varName}}}".`)
  }

  const sendRef = useRef<() => void>(() => {})
  sendRef.current = () => {
    if (isActive && !sending) void send()
  }

  useEffect(() => {
    if (!isActive) return
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
        event.preventDefault()
        sendRef.current()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isActive])

  function edit(mutator: (draft: RequestDefinition) => void) {
    const preview = structuredClone(request)
    mutator(preview)
    if (JSON.stringify(preview) === JSON.stringify(request)) return
    setLocalError(null)
    setHistoryError(null)
    onChange(mutator)
  }

  async function send() {
    if (sending) return
    const nextRunId = createId()
    setRunId(nextRunId)
    setSending(true)
    if (response && !response.error) {
      setPreviousResponse(response)
    }
    setResponse(null)
    setScriptResult(undefined)
    setLocalError(null)
    setHistoryError(null)
    try {
      const normalizedRequest = structuredClone(request)
      normalizedRequest.url = normalizeHttpUrl(normalizedRequest.url)
      if (normalizedRequest.url !== request.url) onChange((draft) => { draft.url = normalizedRequest.url })
      const result = await onSend(normalizedRequest, nextRunId)
      setResponse(result.response)
      setScriptResult(result.scriptResult)
      setHistoryError(result.historyError ?? null)
    } catch (error) {
      setLocalError(formatError(error))
    } finally {
      setRunId(null)
      setSending(false)
    }
  }

  const auth = request.auth
  return (
    <div className="request-editor">
      <div className="request-meta-bar">
        <div className="request-identity">
          <label className="request-name-field">
            <span className="sr-only">Request name</span>
            <input
              aria-label="Request name"
              placeholder="Untitled request"
              value={request.name}
              onChange={(event) => edit((draft) => { draft.name = event.target.value })}
            />
          </label>
          <label className="request-description-inline">
            <span className="sr-only">Description</span>
            <input
              aria-label="Description"
              value={request.description ?? ''}
              placeholder="Add request note…"
              onChange={(event) => {
                const value = event.target.value
                edit((draft) => { draft.description = value })
              }}
            />
          </label>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="button button-small button-secondary"
            aria-pressed={layout === 'stack'}
            onClick={() => setLayout((current) => current === 'split' ? 'stack' : 'split')}
          >
            {layout === 'split' ? 'Stack view' : 'Split view'}
          </button>
          <button type="button" className="button button-small button-secondary" onClick={onDuplicate}>Duplicate</button>
          <button type="button" className="button button-small button-danger" onClick={onDelete}>Delete</button>
        </div>
      </div>

      <div className="request-command-strip">
        <div className="request-command-bar">
          <label className="command-cell method-cell">
            <span className="sr-only">Method</span>
            <select
              aria-label="Method"
              value={request.method}
              onChange={(event) => {
                const value = event.target.value as RequestDefinition['method']
                edit((draft) => { draft.method = value })
              }}
            >
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((method) => <option key={method}>{method}</option>)}
            </select>
          </label>
          <label className="command-cell url-cell">
            <span className="sr-only">URL</span>
            <VariableInput
              inputRef={urlInputRef}
              className="url-variable-input"
              ariaLabel="URL"
              type="text"
              inputMode="url"
              value={request.url}
              environment={environment}
              onUpdateVariable={onUpdateVariable}
              placeholder="https://api.example.com/users (or paste a cURL command)"
              onBlur={() => edit((draft) => { draft.url = normalizeHttpUrl(draft.url) })}
              onPaste={handleUrlPaste}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !sending) {
                  event.preventDefault()
                  void send()
                }
              }}
              onChange={(nextValue) => edit((draft) => { draft.url = nextValue })}
            />
          </label>
          <label className="command-cell timeout-cell">
            <span className="timeout-unit">ms</span>
            <input
              aria-label="Timeout in milliseconds"
              type="number"
              min={1000}
              max={300000}
              step={1000}
              value={request.timeoutMs}
              onChange={(event) => {
                const value = event.target.valueAsNumber
                if (!Number.isNaN(value)) edit((draft) => { draft.timeoutMs = value })
              }}
            />
          </label>
          {sending ? (
            <button type="button" className="button button-danger send-button" onClick={() => runId && onCancel(runId)}>
              Cancel
            </button>
          ) : (
            <button type="button" className="button send-button" title="Send request (Ctrl+Enter)" onClick={() => { void send() }}>
              Send
            </button>
          )}
        </div>
      </div>

      <div
        ref={splitContainerRef}
        className={`workbench-split ${layout === 'stack' ? 'is-stacked' : ''} ${resizingSplit ? 'is-resizing' : ''}`}
        style={layout === 'split' ? ({ '--workbench-split-left': `${splitRatio}%` } as CSSProperties) : undefined}
      >
        <div className="workbench-request-pane">
          {layout === 'split' && (
            <div
              className="pane-resizer pane-resizer-right"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize request and response panes"
              title="Drag to resize · Double-click to reset"
              onDoubleClick={() => setSplitRatio(DEFAULT_SPLIT_RATIO)}
              onPointerDown={(event) => {
                event.preventDefault()
                const container = splitContainerRef.current
                if (!container) return
                const rect = container.getBoundingClientRect()
                if (rect.width <= 0) return
                setResizingSplit(true)
                const target = event.currentTarget
                target.setPointerCapture(event.pointerId)
                const onMove = (moveEvent: PointerEvent) => {
                  const pct = ((moveEvent.clientX - rect.left) / rect.width) * 100
                  setSplitRatio(Math.max(MIN_SPLIT_RATIO, Math.min(MAX_SPLIT_RATIO, Math.round(pct * 10) / 10)))
                }
                const onUp = () => {
                  setResizingSplit(false)
                  target.removeEventListener('pointermove', onMove)
                  target.removeEventListener('pointerup', onUp)
                  target.removeEventListener('pointercancel', onUp)
                }
                target.addEventListener('pointermove', onMove)
                target.addEventListener('pointerup', onUp)
                target.addEventListener('pointercancel', onUp)
              }}
            />
          )}
          <div
            className="request-tabs"
            role="tablist"
            aria-label="Request configuration"
            onKeyDown={(event) => {
              const order: RequestTab[] = ['params', 'headers', 'auth', 'body', 'scripts', 'examples', 'code']
              const current = order.indexOf(tab)
              if (event.key === 'ArrowRight') {
                event.preventDefault()
                setTab(order[(current + 1) % order.length])
              } else if (event.key === 'ArrowLeft') {
                event.preventDefault()
                setTab(order[(current - 1 + order.length) % order.length])
              }
            }}
          >
            {([
              ['params', 'Params', request.query.length],
              ['headers', 'Headers', request.headers.length],
              ['auth', 'Auth', auth.type === 'none' ? 0 : 1],
              ['body', 'Body', request.body.type === 'none' ? 0 : 1],
              ['scripts', 'Scripts', scriptCount],
              ['examples', 'Examples', request.examples?.length ?? 0],
              ['code', 'Code', 0]
            ] as const).map(([id, label, count]) => (
              <button
                type="button"
                role="tab"
                id={`req-tab-${id}`}
                aria-selected={tab === id}
                aria-controls="req-tabpanel"
                className={tab === id ? 'active' : ''}
                key={id}
                onClick={() => setTab(id)}
              >
                {label}
                {count > 0 && <span className="tab-count">{count}</span>}
              </button>
            ))}
          </div>

          <div className="request-tab-content" role="tabpanel" id="req-tabpanel" aria-labelledby={`req-tab-${tab}`}>
            {tab === 'params' && (
              <KeyValueEditor
                title="Query parameters"
                fields={request.query}
                environment={environment}
                onUpdateVariable={onUpdateVariable}
                emptyText="No query parameters. Type {{ in any value field for variable snippets."
                onChange={(fields) => edit((draft) => { draft.query = fields })}
              />
            )}
            {tab === 'headers' && (
              <div className="headers-tab-stack">
                {inheritance.inheritedHeaders.length > 0 && (
                  <div className="inherited-box">
                    <div className="inherited-box-head">
                      <strong>Inherited headers ({inheritance.inheritedHeaders.length})</strong>
                      <small>Merged automatically from parent collection/folders.</small>
                    </div>
                    <div className="inherited-list">
                      {inheritance.inheritedHeaders.map((entry) => (
                        <div className={`inherited-row ${entry.overridden ? 'is-overridden' : ''}`} key={`${entry.sourceName}:${entry.key}`}>
                          <code>{entry.key}</code>
                          <span>{entry.value}</span>
                          <small>{entry.overridden ? 'Overridden' : entry.sourceName}</small>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <KeyValueEditor
                  title="Request headers"
                  fields={request.headers}
                  environment={environment}
                  onUpdateVariable={onUpdateVariable}
                  emptyText="No custom headers. Type {{ in any value field for variable snippets."
                  onChange={(fields) => edit((draft) => { draft.headers = fields })}
                />
              </div>
            )}
            {tab === 'auth' && (
              <div className="auth-editor">
                <label className="field auth-type-field">
                  <span>Authentication</span>
                  <select
                    value={auth.type}
                    onChange={(event) => {
                      const firstSecret = secrets[0]?.id ?? ''
                      const type = event.target.value
                      const next: AuthConfig = type === 'inherit'
                        ? { type: 'inherit' }
                        : type === 'basic'
                          ? { type: 'basic', username: '', passwordSecretId: firstSecret }
                          : type === 'bearer'
                            ? { type: 'bearer', tokenSecretId: firstSecret }
                            : type === 'apiKey'
                              ? { type: 'apiKey', key: 'X-API-Key', placement: 'header', valueSecretId: firstSecret }
                              : type === 'oauth2'
                                ? createDefaultOAuth2Auth(firstSecret)
                                : { type: 'none' }
                      edit((draft) => { draft.auth = next })
                    }}
                  >
                    <option value="inherit">Inherit from parent</option>
                    <option value="none">No Auth</option>
                    <option value="basic">Basic Auth</option>
                    <option value="bearer">Bearer Token</option>
                    <option value="apiKey">API Key</option>
                    <option value="oauth2">OAuth 2.0 (Client Credentials / PKCE)</option>
                  </select>
                </label>
                {auth.type === 'inherit' && (
                  <div className="inherited-box">
                    {inheritance.inheritedAuth ? (
                      <>
                        <strong>Inheriting {inheritance.inheritedAuth.auth.type} auth from "{inheritance.inheritedAuth.sourceName}"</strong>
                        <small>Configured on the parent collection or folder. Switch Authentication above to override for this request.</small>
                      </>
                    ) : (
                      <>
                        <strong>No parent authentication configured</strong>
                        <small>Set Auth on this request’s parent collection or folder to inherit it automatically.</small>
                      </>
                    )}
                  </div>
                )}
                {auth.type === 'basic' && (
                  <div className="auth-fields">
                    <label className="field">
                      <span>Username</span>
                      <input
                        value={auth.username}
                        onChange={(event) => {
                          const value = event.target.value
                          edit((draft) => { if (draft.auth.type === 'basic') draft.auth.username = value })
                        }}
                      />
                    </label>
                    <AuthSecretSelect
                      label="Password secret"
                      value={auth.passwordSecretId}
                      secrets={secrets}
                      onChange={(value) => edit((draft) => { if (draft.auth.type === 'basic') draft.auth.passwordSecretId = value })}
                    />
                  </div>
                )}
                {auth.type === 'bearer' && (
                  <AuthSecretSelect
                    label="Bearer token secret"
                    value={auth.tokenSecretId}
                    secrets={secrets}
                    onChange={(value) => edit((draft) => { if (draft.auth.type === 'bearer') draft.auth.tokenSecretId = value })}
                  />
                )}
                {auth.type === 'apiKey' && (
                  <div className="auth-fields">
                    <label className="field">
                      <span>Key name</span>
                      <input
                        value={auth.key}
                        onChange={(event) => {
                          const value = event.target.value
                          edit((draft) => { if (draft.auth.type === 'apiKey') draft.auth.key = value })
                        }}
                      />
                    </label>
                    <label className="field">
                      <span>Add to</span>
                      <select
                        value={auth.placement}
                        onChange={(event) => {
                          const value = event.target.value as 'header' | 'query'
                          edit((draft) => { if (draft.auth.type === 'apiKey') draft.auth.placement = value })
                        }}
                      >
                        <option value="header">Header</option>
                        <option value="query">Query params</option>
                      </select>
                    </label>
                    <AuthSecretSelect
                      label="API key secret"
                      value={auth.valueSecretId}
                      secrets={secrets}
                      onChange={(value) => edit((draft) => { if (draft.auth.type === 'apiKey') draft.auth.valueSecretId = value })}
                    />
                  </div>
                )}
                {auth.type === 'oauth2' && (
                  <OAuth2AuthEditor
                    auth={auth}
                    environment={environment}
                    onUpdateVariable={onUpdateVariable}
                    onNotify={onNotify}
                    onChange={(nextAuth) => edit((draft) => { draft.auth = nextAuth })}
                  />
                )}
                {auth.type === 'none' && <div className="empty-rows">Choose an authentication method or send without authentication.</div>}
              </div>
            )}
            {tab === 'body' && (
              <div className="body-editor">
                <div className="body-controls-row">
                  <label className="field body-type-field">
                    <span>Body type</span>
                    <select
                      value={request.body.type}
                      onChange={(event) => {
                        const type = event.target.value
                        const body: RequestBody = type === 'raw'
                          ? { type: 'raw', format: 'json', content: '' }
                          : type === 'graphql'
                            ? { type: 'graphql', query: 'query {\n  \n}', variables: '{}' }
                            : type === 'urlencoded'
                              ? { type: 'urlencoded', fields: [] }
                              : type === 'multipart'
                                ? { type: 'multipart', fields: [] }
                                : { type: 'none' }
                        edit((draft) => { draft.body = body })
                      }}
                    >
                      <option value="none">No body</option>
                      <option value="raw">Raw</option>
                      <option value="graphql">GraphQL</option>
                      <option value="urlencoded">URL-encoded</option>
                      <option value="multipart">Multipart form</option>
                    </select>
                  </label>
                  {request.body.type === 'raw' && (
                    <label className="field raw-format-field">
                      <span>Format</span>
                      <select
                        value={request.body.format}
                        onChange={(event) => {
                          const format = event.target.value as 'json' | 'text' | 'xml'
                          edit((draft) => { if (draft.body.type === 'raw') draft.body.format = format })
                        }}
                      >
                        <option value="json">JSON</option>
                        <option value="text">Text</option>
                        <option value="xml">XML</option>
                      </select>
                    </label>
                  )}
                </div>
                {request.body.type === 'none' && <div className="empty-rows">This request has no body.</div>}
                {request.body.type === 'raw' && (
                  <label className="field">
                    <span>Request body</span>
                    <HighlightedTextarea
                      className="raw-body-input"
                      rows={12}
                      ariaLabel="Request body"
                      value={request.body.content}
                      environment={environment}
                      onUpdateVariable={onUpdateVariable}
                      placeholder={'{\n  "name": "{{userName}}"\n}'}
                      onChange={(value) => edit((draft) => { if (draft.body.type === 'raw') draft.body.content = value })}
                    />
                  </label>
                )}
                {request.body.type === 'graphql' && (
                  <div className="graphql-editor">
                    <label className="field">
                      <span>GraphQL query</span>
                      <HighlightedTextarea
                        className="raw-body-input"
                        rows={8}
                        ariaLabel="GraphQL query"
                        value={request.body.query}
                        environment={environment}
                        onUpdateVariable={onUpdateVariable}
                        placeholder={'query GetUser($id: ID!) {\n  user(id: $id) { id name }\n}'}
                        onChange={(value) => edit((draft) => { if (draft.body.type === 'graphql') draft.body.query = value })}
                      />
                    </label>
                    <label className="field">
                      <span>GraphQL variables (JSON)</span>
                      <HighlightedTextarea
                        className="raw-body-input graphql-vars-input"
                        rows={5}
                        ariaLabel="GraphQL variables"
                        value={request.body.variables}
                        environment={environment}
                        onUpdateVariable={onUpdateVariable}
                        placeholder={'{\n  "id": "{{userId}}"\n}'}
                        onChange={(value) => edit((draft) => { if (draft.body.type === 'graphql') draft.body.variables = value })}
                      />
                    </label>
                  </div>
                )}
                {request.body.type === 'urlencoded' && (
                  <KeyValueEditor
                    title="Form fields"
                    fields={request.body.fields}
                    environment={environment}
                    onUpdateVariable={onUpdateVariable}
                    emptyText="No form fields yet."
                    onChange={(fields) => edit((draft) => { if (draft.body.type === 'urlencoded') draft.body.fields = fields })}
                  />
                )}
                {request.body.type === 'multipart' && (
                  <div className="key-value-editor">
                    <div className="key-value-heading">
                      <span>Multipart fields</span>
                      <div className="button-row">
                        <button
                          type="button"
                          className="button button-small button-secondary"
                          onClick={() => { void pickMultipartFile() }}
                        >
                          + Add file
                        </button>
                        <button
                          type="button"
                          className="button button-small button-secondary"
                          onClick={() => edit((draft) => {
                            if (draft.body.type === 'multipart') draft.body.fields.push({ type: 'text', id: createId(), key: '', value: '', enabled: true })
                          })}
                        >
                          + Add field
                        </button>
                      </div>
                    </div>
                    {request.body.fields.length === 0 ? (
                      <div className="empty-rows">No multipart fields yet.</div>
                    ) : request.body.fields.map((field, index) => (
                      <div className={`multipart-row ${field.type === 'file' ? 'is-file-row' : ''}`} key={field.id}>
                        <input
                          type="checkbox"
                          aria-label="Enable multipart field"
                          checked={field.enabled}
                          onChange={(event) => {
                            const enabled = event.target.checked
                            edit((draft) => { if (draft.body.type === 'multipart') draft.body.fields[index].enabled = enabled })
                          }}
                        />
                        <select
                          aria-label="Multipart field type"
                          value={field.type}
                          onChange={(event) => {
                            const type = event.target.value
                            edit((draft) => {
                              if (draft.body.type !== 'multipart') return
                              const previous = draft.body.fields[index]
                              draft.body.fields[index] = type === 'file'
                                ? { type: 'file', id: previous.id, key: previous.key, filePath: '', encoding: 'file', enabled: previous.enabled }
                                : { type: 'text', id: previous.id, key: previous.key, value: '', enabled: previous.enabled }
                            })
                          }}
                        >
                          <option value="text">Text</option>
                          <option value="file">File</option>
                        </select>
                        <input
                          aria-label="Multipart field key"
                          placeholder="Key"
                          value={field.key}
                          onChange={(event) => {
                            const key = event.target.value
                            edit((draft) => { if (draft.body.type === 'multipart') draft.body.fields[index].key = key })
                          }}
                        />
                        {field.type === 'text' ? (
                          <VariableInput
                            ariaLabel="Multipart field value"
                            placeholder="Value / supports {{variables}}"
                            value={field.value}
                            environment={environment}
                            onUpdateVariable={onUpdateVariable}
                            onChange={(nextValue) => {
                              edit((draft) => {
                                if (draft.body.type === 'multipart' && draft.body.fields[index].type === 'text') draft.body.fields[index].value = nextValue
                              })
                            }}
                          />
                        ) : (
                          <div className="multipart-file-control">
                            <input
                              aria-label="Multipart file path"
                              placeholder="Choose file or {{variable}}"
                              title={field.filePath}
                              value={field.filePath}
                              onChange={(event) => {
                                const filePath = event.target.value
                                edit((draft) => {
                                  if (draft.body.type === 'multipart' && draft.body.fields[index].type === 'file') draft.body.fields[index].filePath = filePath
                                })
                              }}
                            />
                            <button
                              type="button"
                              className="button button-small button-secondary"
                              onClick={() => { void pickMultipartFile(index) }}
                            >
                              Browse
                            </button>
                            <select
                              aria-label="File send format"
                              title="Send as binary file upload or auto-convert to Base64"
                              value={field.encoding ?? 'file'}
                              onChange={(event) => {
                                const encoding = event.target.value as FileEncodingMode
                                edit((draft) => {
                                  if (draft.body.type === 'multipart' && draft.body.fields[index].type === 'file') {
                                    draft.body.fields[index].encoding = encoding
                                  }
                                })
                              }}
                            >
                              <option value="file">Binary file</option>
                              <option value="base64">Base64</option>
                              <option value="dataUrl">Data URL</option>
                            </select>
                          </div>
                        )}
                        <button
                          type="button"
                          className="icon-button"
                          aria-label="Remove field"
                          onClick={() => edit((draft) => {
                            if (draft.body.type === 'multipart') draft.body.fields.splice(index, 1)
                          })}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                    <small className="field-hint">
                      Choose a local file (or use {'{{variable}}'}). Switch between Binary file upload, Base64, or Data URL per row.
                    </small>
                  </div>
                )}
                {request.body.type !== 'none' && request.body.type !== 'multipart' && (
                  <div className="file-base64-panel">
                    <div className="key-value-heading">
                      <div>
                        <span>File to Base64 {(request.files?.length ?? 0) > 0 && <span className="count-badge">{request.files?.length}</span>}</span>
                        <small className="file-base64-subtitle">
                          Pick a local file to auto-convert to Base64 on Send (set a JSON/form field or reference {'{{variable}}'}).
                        </small>
                      </div>
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        onClick={() => { void pickBase64Attachment() }}
                      >
                        + Pick file (Base64)
                      </button>
                    </div>
                    {(request.files?.length ?? 0) === 0 ? (
                      <div className="empty-rows">
                        No files attached. Click &ldquo;+ Pick file (Base64)&rdquo; to auto-encode a document on send.
                      </div>
                    ) : (
                      <div className="file-base64-list">
                        {(request.files ?? []).map((binding) => (
                          <div className="file-base64-card" key={binding.id}>
                            <div className="file-base64-top">
                              <input
                                type="checkbox"
                                aria-label="Enable file to Base64 binding"
                                checked={binding.enabled}
                                onChange={(event) => {
                                  const enabled = event.target.checked
                                  edit((draft) => {
                                    const target = draft.files?.find((entry) => entry.id === binding.id)
                                    if (target) target.enabled = enabled
                                  })
                                }}
                              />
                              <input
                                className="file-base64-path"
                                aria-label="File path"
                                placeholder="Select a local file…"
                                title={binding.filePath}
                                value={binding.filePath}
                                onChange={(event) => {
                                  const filePath = event.target.value
                                  edit((draft) => {
                                    const target = draft.files?.find((entry) => entry.id === binding.id)
                                    if (target) target.filePath = filePath
                                  })
                                }}
                              />
                              <button
                                type="button"
                                className="button button-small button-secondary"
                                onClick={() => { void pickBase64Attachment(binding.id) }}
                              >
                                Browse
                              </button>
                              <select
                                aria-label="Base64 encoding format"
                                value={binding.encoding}
                                onChange={(event) => {
                                  const encoding = event.target.value as 'base64' | 'dataUrl'
                                  edit((draft) => {
                                    const target = draft.files?.find((entry) => entry.id === binding.id)
                                    if (target) target.encoding = encoding
                                  })
                                }}
                              >
                                <option value="base64">Base64 (raw)</option>
                                <option value="dataUrl">Data URL</option>
                              </select>
                              <button
                                type="button"
                                className="button button-small button-secondary"
                                title="Encode file and copy Base64 to clipboard"
                                onClick={() => { void copyFileAsBase64(binding) }}
                              >
                                {copiedFileId === binding.id ? 'Copied' : 'Copy'}
                              </button>
                              <button
                                type="button"
                                className="icon-button"
                                aria-label="Remove attached file"
                                onClick={() => edit((draft) => {
                                  const next = (draft.files ?? []).filter((entry) => entry.id !== binding.id)
                                  if (next.length === 0) delete draft.files
                                  else draft.files = next
                                })}
                              >
                                ×
                              </button>
                            </div>
                            <div className="file-base64-meta">
                              <label className="file-base64-inline-field">
                                <span>Body field</span>
                                <input
                                  aria-label="Target body field"
                                  placeholder="e.g. file or document.base64"
                                  value={binding.bodyField ?? ''}
                                  onChange={(event) => {
                                    const bodyField = event.target.value
                                    edit((draft) => {
                                      const target = draft.files?.find((entry) => entry.id === binding.id)
                                      if (target) target.bodyField = bodyField
                                    })
                                  }}
                                />
                              </label>
                              <label className="file-base64-inline-field">
                                <span>Variable</span>
                                <input
                                  aria-label="Base64 variable name"
                                  placeholder="fileBase64"
                                  value={binding.variable}
                                  onChange={(event) => {
                                    const variable = event.target.value
                                    edit((draft) => {
                                      const target = draft.files?.find((entry) => entry.id === binding.id)
                                      if (target) target.variable = variable
                                    })
                                  }}
                                />
                              </label>
                              {binding.variable.trim() && (
                                <span
                                  className="file-base64-chips"
                                  title={`Also exposes {{${binding.variable.trim()}_name}} and {{${binding.variable.trim()}_mime}}`}
                                >
                                  <code>{`{{${binding.variable.trim()}}}`}</code>
                                  <code>{`{{${binding.variable.trim()}_name}}`}</code>
                                  <code>{`{{${binding.variable.trim()}_mime}}`}</code>
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            {tab === 'scripts' && (
              <div className="scripts-editor">
                <div className="script-phase-bar">
                  <div className="button-row" role="group" aria-label="Script timing">
                    <button
                      type="button"
                      className={`button button-small ${scriptPhase === 'postResponse' ? '' : 'button-secondary'}`}
                      aria-pressed={scriptPhase === 'postResponse'}
                      onClick={() => setScriptPhase('postResponse')}
                    >
                      Post-response
                    </button>
                    <button
                      type="button"
                      className={`button button-small ${scriptPhase === 'preRequest' ? '' : 'button-secondary'}`}
                      aria-pressed={scriptPhase === 'preRequest'}
                      onClick={() => setScriptPhase('preRequest')}
                    >
                      Pre-request
                    </button>
                  </div>
                  {(scriptPhase === 'postResponse' ? request.scripts?.postResponse : request.scripts?.preRequest)?.trim() && (
                    <button
                      type="button"
                      className="button button-small button-secondary"
                      onClick={() => edit((draft) => {
                        if (!draft.scripts) return
                        if (scriptPhase === 'postResponse') delete draft.scripts.postResponse
                        else delete draft.scripts.preRequest
                        if (!draft.scripts.preRequest && !draft.scripts.postResponse) delete draft.scripts
                      })}
                    >
                      Clear script
                    </button>
                  )}
                </div>

                <div className="script-snippets" aria-label="Script snippets">
                  <span>Snippets</span>
                  {(scriptPhase === 'postResponse' ? POST_RESPONSE_SNIPPETS : PRE_REQUEST_SNIPPETS).map((snippet) => (
                    <button
                      type="button"
                      className="variable-chip"
                      key={snippet.label}
                      onClick={() => edit((draft) => {
                        const existing = draft.scripts?.[scriptPhase] ?? ''
                        const nextCode = existing.trim() ? `${existing.trimEnd()}\n\n${snippet.code}` : snippet.code
                        draft.scripts = { ...draft.scripts, [scriptPhase]: nextCode }
                      })}
                    >
                      {snippet.label}
                    </button>
                  ))}
                </div>

                <label className="field">
                  <span>{scriptPhase === 'postResponse' ? 'Post-response script (JavaScript)' : 'Pre-request script (JavaScript)'}</span>
                  <textarea
                    className="script-input"
                    aria-label={scriptPhase === 'postResponse' ? 'Post-response script' : 'Pre-request script'}
                    rows={10}
                    spellCheck={false}
                    placeholder={
                      scriptPhase === 'postResponse'
                        ? 'const data = pm.response.json();\nif (data.token) {\n  pm.environment.setSecret("bearerToken", data.token);\n}'
                        : 'pm.environment.set("timestamp", String(Date.now()));'
                    }
                    value={request.scripts?.[scriptPhase] ?? ''}
                    onChange={(event) => {
                      const value = event.target.value
                      edit((draft) => {
                        const next = { ...draft.scripts, [scriptPhase]: value }
                        if (!next.preRequest && !next.postResponse) delete draft.scripts
                        else draft.scripts = next
                      })
                    }}
                  />
                  <small className="script-api-note">
                    {scriptPhase === 'postResponse'
                      ? 'Runs after receiving a response. Use pm.environment.setSecret("bearerToken", token) to store encrypted secrets for Auth -> Bearer Token and {{bearerToken}}, or pm.environment.set(key, value) for plaintext variables.'
                      : 'Runs right before sending. Variables written with pm.environment.set() or setSecret() are immediately available to this request.'}
                  </small>
                </label>
              </div>
            )}
            {tab === 'examples' && (
              <div className="examples-panel">
                <div className="examples-toolbar">
                  <div>
                    <strong>Saved response examples ({request.examples?.length ?? 0})</strong>
                    <small>Document expected payloads (200 OK, 400 Error, etc.) — automatically shown in Docs and Git YAML.</small>
                  </div>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    onClick={() => edit((draft) => {
                      const nextExample: ResponseExample = {
                        id: createId(),
                        name: '200 OK',
                        status: 200,
                        headers: { 'content-type': 'application/json' },
                        body: '{\n  "ok": true\n}',
                        createdAt: new Date().toISOString()
                      }
                      draft.examples = [...(draft.examples ?? []), nextExample]
                    })}
                  >
                    + New example
                  </button>
                </div>

                {(request.examples?.length ?? 0) === 0 ? (
                  <div className="empty-rows">
                    No saved response examples yet. Send this request and click <strong>Save example</strong> in the Response panel, or create one manually above.
                  </div>
                ) : (
                  <div className="examples-list">
                    {(request.examples ?? []).map((ex) => {
                      const isOk = ex.status >= 200 && ex.status < 400
                      return (
                        <div className="example-card" key={ex.id}>
                          <div className="example-card-head">
                            <span className={`response-status ${isOk ? 'ok' : 'bad'}`}>{ex.status}</span>
                            <input
                              aria-label="Example name"
                              className="example-name-input"
                              value={ex.name}
                              placeholder="Example name (e.g. 200 OK)"
                              onChange={(event) => {
                                const name = event.target.value
                                edit((draft) => {
                                  const item = draft.examples?.find((e) => e.id === ex.id)
                                  if (item) item.name = name
                                })
                              }}
                            />
                            <input
                              aria-label="Example status code"
                              className="example-status-input"
                              type="number"
                              min={100}
                              max={599}
                              value={ex.status}
                              onChange={(event) => {
                                const val = event.target.valueAsNumber
                                if (Number.isNaN(val)) return
                                edit((draft) => {
                                  const item = draft.examples?.find((e) => e.id === ex.id)
                                  if (item) item.status = Math.max(100, Math.min(599, Math.round(val)))
                                })
                              }}
                            />
                            <button
                              type="button"
                              className="button button-small button-secondary"
                              onClick={() => {
                                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                                  void navigator.clipboard.writeText(ex.body)
                                  onNotify?.(`Copied example "${ex.name}" body.`)
                                }
                              }}
                            >
                              Copy
                            </button>
                            <button
                              type="button"
                              className="icon-button icon-button-danger"
                              aria-label={`Delete example ${ex.name}`}
                              title="Delete example"
                              onClick={() => edit((draft) => {
                                const remaining = (draft.examples ?? []).filter((e) => e.id !== ex.id)
                                if (remaining.length === 0) delete draft.examples
                                else draft.examples = remaining
                              })}
                            >
                              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <path d="M2.5 4.25h11" />
                                <path d="M6 4.25V2.75a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75v1.5" />
                                <path d="M3.75 4.25l.65 8.5a1.25 1.25 0 0 0 1.25 1.15h4.7a1.25 1.25 0 0 0 1.25-1.15l.65-8.5" />
                                <path d="M6.5 7v4M9.5 7v4" />
                              </svg>
                            </button>
                          </div>
                          <textarea
                            className="example-body-textarea"
                            aria-label={`Example body for ${ex.name}`}
                            rows={6}
                            spellCheck={false}
                            value={ex.body}
                            onChange={(event) => {
                              const body = event.target.value
                              edit((draft) => {
                                const item = draft.examples?.find((e) => e.id === ex.id)
                                if (item) item.body = body
                              })
                            }}
                          />
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
            {tab === 'code' && (
              <div className="code-snippet-panel">
                <div className="code-snippet-toolbar">
                  <div className="code-snippet-languages" role="group" aria-label="Code snippet language">
                    {SNIPPET_LANGUAGES.map((lang) => (
                      <button
                        type="button"
                        key={lang.id}
                        className={`button button-small ${snippetLanguage === lang.id ? '' : 'button-secondary'}`}
                        aria-pressed={snippetLanguage === lang.id}
                        onClick={() => setSnippetLanguage(lang.id)}
                      >
                        {lang.label}
                      </button>
                    ))}
                  </div>
                  <div className="code-snippet-actions">
                    {environment && (
                      <label className="code-snippet-toggle">
                        <input
                          type="checkbox"
                          checked={resolveSnippetVars}
                          onChange={(event) => setResolveSnippetVars(event.target.checked)}
                        />
                        <span>Resolve plaintext vars</span>
                      </label>
                    )}
                    <button
                      type="button"
                      className="button button-small"
                      onClick={() => { void copyCodeSnippet() }}
                    >
                      {snippetCopied ? 'Copied' : 'Copy snippet'}
                    </button>
                  </div>
                </div>
                <pre className="code-snippet-pre" aria-label="Generated code snippet"><code>{codeSnippet.code}</code></pre>
                {codeSnippet.notes.length > 0 && (
                  <small className="script-api-note">{codeSnippet.notes.join(' ')}</small>
                )}
              </div>
            )}
          </div>
        </div>

        <div className="workbench-response-pane">
          {(localError || historyError) && (
            <div className="request-error" role="alert">
              {localError ?? `Response received, but history could not be saved: ${historyError}`}
            </div>
          )}
          <ResponseViewer
            response={response}
            previousResponse={previousResponse}
            scriptResult={scriptResult}
            onInsertPostScript={appendPostResponseScript}
            onUpdateVariable={onUpdateVariable}
            onSaveExample={(example) => {
              edit((draft) => {
                draft.examples = [...(draft.examples ?? []), example]
              })
              onNotify?.(`Saved response example "${example.name}".`)
            }}
            onNotify={onNotify}
          />
        </div>
      </div>
    </div>
  )
}
