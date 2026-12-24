import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { Collection, Environment, FileEncodingMode, RequestDefinition } from '../../shared/domain'
import { parseSequenceDataInput } from '../../shared/data-table'
import type { SequenceLoadProgressEvent, SequenceLoadTestResult, SequenceStepProgressEvent } from '../../shared/ipc'
import type { Assertion, RunReport, SequenceDefinition, SequenceStep, StepConditionOperator, StepInputPrompt, StepReport } from '../../shared/testing'
import { HighlightedCode } from './CodeHighlight'
import { ConfirmDeleteModal, type DeleteConfirmationTarget } from './ConfirmDeleteModal'
import { SequenceResultModal } from './SequenceResultModal'
import { cloneSequenceStep, createId, createSequence, createSequenceStep, flattenRequestsWithLocation, type RequestWithLocation } from './workspace-utils'

interface SequenceRunRangeOptions {
  startStepIndex?: number
  endStepIndex?: number
  seedVariables?: Record<string, string>
}

interface SequencesViewProps {
  sequences: SequenceDefinition[]
  collections: Collection[]
  activeEnvironment?: Environment
  isActive?: boolean
  onChange: (mutator: (sequences: SequenceDefinition[]) => void) => void
  onRun: (
    sequenceId: string,
    runId: string,
    dataRows?: Array<Record<string, string>>,
    dataFilePath?: string,
    options?: SequenceRunRangeOptions
  ) => Promise<RunReport>
  onCancel: (runId: string) => void
  onSaveWorkspace?: () => Promise<unknown>
  onOpenReports?: () => void
  onOpenRequest?: (requestId: string) => void
}

interface LoadedDataFile {
  filePath: string
  fileName: string
  sizeBytes: number
  format: 'csv' | 'json'
  columns: string[]
  rowCount: number
  preview: string
}

interface SequenceDataDraft {
  dataInput: string
  loadedFileName?: string | null
  loadedDataFile: LoadedDataFile | null
}

const SEQUENCE_DATA_STORAGE_KEY = 'perseid-sequence-data-drafts'
const MAX_PERSISTED_INLINE_CHARS = 512_000
const EMPTY_DATA_DRAFT: SequenceDataDraft = {
  dataInput: '',
  loadedFileName: null,
  loadedDataFile: null
}

function loadStoredDataDrafts(): Record<string, SequenceDataDraft> {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(SEQUENCE_DATA_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const cleaned: Record<string, SequenceDataDraft> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue
      const record = value as Record<string, unknown>
      const dataInput = typeof record.dataInput === 'string' ? record.dataInput : ''
      const loadedFileName = typeof record.loadedFileName === 'string' ? record.loadedFileName : null
      const fileCandidate = record.loadedDataFile
      let loadedDataFile: LoadedDataFile | null = null
      if (fileCandidate && typeof fileCandidate === 'object') {
        const fc = fileCandidate as Record<string, unknown>
        if (
          typeof fc.filePath === 'string' &&
          typeof fc.fileName === 'string' &&
          typeof fc.rowCount === 'number' &&
          (fc.format === 'csv' || fc.format === 'json')
        ) {
          loadedDataFile = {
            filePath: fc.filePath,
            fileName: fc.fileName,
            sizeBytes: typeof fc.sizeBytes === 'number' ? fc.sizeBytes : 0,
            format: fc.format,
            columns: Array.isArray(fc.columns) ? fc.columns.filter((c): c is string => typeof c === 'string') : [],
            rowCount: fc.rowCount,
            preview: typeof fc.preview === 'string' ? fc.preview : ''
          }
        }
      }
      if (dataInput || loadedDataFile) {
        cleaned[key] = { dataInput, loadedFileName, loadedDataFile }
      }
    }
    return cleaned
  } catch {
    return {}
  }
}

function saveStoredDataDrafts(drafts: Record<string, SequenceDataDraft>): void {
  if (typeof window === 'undefined') return
  try {
    const serializable: Record<string, SequenceDataDraft> = {}
    for (const [key, draft] of Object.entries(drafts)) {
      if (!draft.dataInput && !draft.loadedDataFile) continue
      if (draft.dataInput.length > MAX_PERSISTED_INLINE_CHARS && !draft.loadedDataFile) continue
      serializable[key] = {
        dataInput: draft.dataInput.length <= MAX_PERSISTED_INLINE_CHARS ? draft.dataInput : '',
        loadedFileName: draft.loadedFileName ?? null,
        loadedDataFile: draft.loadedDataFile
      }
    }
    if (Object.keys(serializable).length === 0) {
      window.localStorage.removeItem(SEQUENCE_DATA_STORAGE_KEY)
    } else {
      window.localStorage.setItem(SEQUENCE_DATA_STORAGE_KEY, JSON.stringify(serializable))
    }
  } catch {
    // Ignore localStorage quota or availability errors
  }
}

function formatBodyBadge(body: RequestDefinition['body']): string {
  if (body.type === 'none') return 'NONE'
  if (body.type === 'raw') return body.format.toUpperCase()
  if (body.type === 'graphql') return 'GRAPHQL'
  if (body.type === 'urlencoded') return 'URLENCODED'
  return 'MULTIPART'
}

function formatRawBodyForDisplay(content: string, format: 'json' | 'text' | 'xml'): string {
  if (format !== 'json' || !content.trim()) return content
  try {
    return JSON.stringify(JSON.parse(content), null, 2)
  } catch {
    return content
  }
}

function extractCopyableBody(body: RequestDefinition['body']): string | null {
  if (body.type === 'raw') return body.content.trim() ? body.content : null
  if (body.type === 'graphql') {
    const parts = [body.query.trim(), body.variables.trim() ? `# Variables\n${body.variables.trim()}` : ''].filter(Boolean)
    return parts.length > 0 ? parts.join('\n\n') : null
  }
  if (body.type === 'urlencoded') {
    const active = body.fields.filter((f) => f.enabled && f.key.trim())
    return active.length > 0 ? active.map((f) => `${f.key}=${f.value}`).join('&') : null
  }
  if (body.type === 'multipart') {
    const active = body.fields.filter((f) => f.enabled && f.key.trim())
    return active.length > 0
      ? active.map((f) => (f.type === 'file' ? `${f.key}=@${f.filePath}` : `${f.key}=${f.value}`)).join('\n')
      : null
  }
  return null
}

function StepRequestBodyPreview({
  request,
  environment,
  onOpenRequest
}: {
  request: RequestDefinition
  environment?: Environment
  onOpenRequest?: (requestId: string) => void
}) {
  const [collapsed, setCollapsed] = useState(false)
  const [expandedHeight, setExpandedHeight] = useState(false)
  const [copied, setCopied] = useState(false)
  const body = request.body
  const badge = formatBodyBadge(body)
  const copyable = extractCopyableBody(body)

  useEffect(() => {
    setCopied(false)
  }, [request.id])

  function handleCopy() {
    if (!copyable || typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(copyable).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    })
  }

  return (
    <div className="seq-body-preview" aria-label="Selected request body preview">
      <div className="seq-body-preview-head">
        <div className="seq-body-preview-title">
          <button
            type="button"
            className="seq-body-toggle"
            aria-expanded={!collapsed}
            onClick={() => setCollapsed((c) => !c)}
          >
            <span className="seq-body-caret" aria-hidden="true">{collapsed ? '▸' : '▾'}</span>
            <strong>Request body</strong>
          </button>
          <span className="seq-body-badge">{badge}</span>
        </div>
        <div className="seq-body-preview-actions">
          {copyable && (
            <button
              type="button"
              className="button button-small button-secondary"
              onClick={handleCopy}
            >
              {copied ? 'Copied' : 'Copy'}
            </button>
          )}
          {!collapsed && (body.type === 'raw' || body.type === 'graphql') && copyable && (
            <button
              type="button"
              className="button button-small button-secondary"
              onClick={() => setExpandedHeight((v) => !v)}
            >
              {expandedHeight ? 'Compact' : 'Expand'}
            </button>
          )}
          {onOpenRequest && (
            <button
              type="button"
              className="button button-small button-secondary"
              title="Open this request in Collections editor"
              onClick={() => onOpenRequest(request.id)}
            >
              Edit
            </button>
          )}
        </div>
      </div>

      {!collapsed && (
        <div className={`seq-body-preview-content ${expandedHeight ? 'is-expanded' : ''}`}>
          {body.type === 'none' ? (
            <div className="seq-body-empty">No request body configured.</div>
          ) : body.type === 'raw' ? (
            body.content.trim() ? (
              <HighlightedCode
                value={formatRawBodyForDisplay(body.content, body.format)}
                className="seq-body-code"
                environment={environment}
              />
            ) : (
              <div className="seq-body-empty">Empty {body.format.toUpperCase()} body.</div>
            )
          ) : body.type === 'graphql' ? (
            <div className="seq-body-graphql">
              {body.query.trim() ? (
                <div>
                  <span className="seq-body-sublabel">Query</span>
                  <HighlightedCode value={body.query} className="seq-body-code" environment={environment} />
                </div>
              ) : (
                <div className="seq-body-empty">Empty GraphQL query.</div>
              )}
              {body.variables.trim() && (
                <div>
                  <span className="seq-body-sublabel">Variables</span>
                  <HighlightedCode
                    value={formatRawBodyForDisplay(body.variables, 'json')}
                    className="seq-body-code"
                    environment={environment}
                  />
                </div>
              )}
            </div>
          ) : body.type === 'urlencoded' ? (
            body.fields.length === 0 ? (
              <div className="seq-body-empty">No form fields configured.</div>
            ) : (
              <div className="seq-body-kv-list">
                {body.fields.map((field) => (
                  <div className={`seq-body-kv-row ${field.enabled ? '' : 'is-disabled'}`} key={field.id}>
                    <code>{field.key || '—'}</code>
                    <span>{field.value || '—'}</span>
                  </div>
                ))}
              </div>
            )
          ) : body.fields.length === 0 ? (
            <div className="seq-body-empty">No multipart fields configured.</div>
          ) : (
            <div className="seq-body-kv-list">
              {body.fields.map((field) => (
                <div className={`seq-body-kv-row ${field.enabled ? '' : 'is-disabled'}`} key={field.id}>
                  <code>{field.key || '—'}</code>
                  <span>
                    {field.type === 'file' ? (
                      <>
                        <em className="seq-body-file-tag">{field.encoding ?? 'file'}</em>{' '}
                        {field.filePath || '(no file selected)'}
                      </>
                    ) : (
                      field.value || '—'
                    )}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function formatDataFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

type NodePhase = 'idle' | 'waiting' | 'prompting' | 'running' | 'retrying' | 'polling' | 'passed' | 'failed' | 'skipped' | 'cancelled'
type InspectorTab = 'general' | 'extract' | 'assert' | 'result'

interface LiveStepState {
  phase: NodePhase
  attempt?: number
  maxAttempts?: number
  delayMs?: number
  durationMs?: number
  httpStatus?: number
  error?: string
}

const SAMPLE_DATA_CSV = 'email,role\nalice@example.com,admin\nbob@example.com,member'

function newOtpPrompt(): StepInputPrompt {
  return {
    id: createId(),
    inputType: 'text',
    label: 'Tolong Masukan OTP',
    variable: 'otp',
    bodyField: 'otp',
    placeholder: 'Masukkan kode OTP',
    secret: true
  }
}

function newFilePrompt(): StepInputPrompt {
  return {
    id: createId(),
    inputType: 'file',
    label: 'Pilih File Dokumen',
    variable: 'documentFile',
    bodyField: 'file',
    fileMode: 'base64',
    accept: '',
    secret: false
  }
}

function newManualPrompt(): StepInputPrompt {
  return {
    id: createId(),
    inputType: 'text',
    label: 'Enter value',
    variable: 'inputValue',
    bodyField: '',
    placeholder: '',
    secret: false
  }
}

function newAssertion(
  source: 'status' | 'responseTime' | 'header' | 'body' | 'json',
  id = createId()
): Assertion {
  if (source === 'status') return { id, source, operator: 'equals', expected: 200 }
  if (source === 'responseTime') return { id, source, operator: 'lessThan', expected: 500 }
  if (source === 'header') return { id, source, path: 'content-type', operator: 'contains', expected: 'application/json' }
  if (source === 'body') return { id, source, operator: 'matches', expected: 'ok' }
  return { id, source, path: 'id', operator: 'exists' }
}

function parseJsonInput(value: string): string | number | boolean | null | object | unknown[] {
  try {
    return JSON.parse(value) as string | number | boolean | null | object | unknown[]
  } catch {
    return value
  }
}

function formatRequestLocation(entry: RequestWithLocation): string {
  return entry.folderPath.length > 0
    ? `${entry.collectionName} / ${entry.folderPath.join(' / ')}`
    : entry.collectionName
}

function DuplicateIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.25" />
      <path d="M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5A1.25 1.25 0 0 0 3.75 10.5H5.5" />
    </svg>
  )
}

function TrashIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 4.25h11" />
      <path d="M6 4.25V2.75a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75v1.5" />
      <path d="M3.75 4.25l.65 8.5a1.25 1.25 0 0 0 1.25 1.15h4.7a1.25 1.25 0 0 0 1.25-1.15l.65-8.5" />
      <path d="M6.5 7v4M9.5 7v4" />
    </svg>
  )
}

interface TargetRequestPickerProps {
  value: string
  entries: RequestWithLocation[]
  selectedEntry?: RequestWithLocation
  onChange: (requestId: string) => void
}

function TargetRequestPicker({ value, entries, selectedEntry, onChange }: TargetRequestPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highlightIdx, setHighlightIdx] = useState(0)
  const rootRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const filtered = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (terms.length === 0) return entries
    return entries.filter((entry) => {
      const haystack = [
        entry.collectionName,
        ...entry.folderPath,
        entry.request.method,
        entry.request.name,
        entry.request.url
      ]
        .join(' ')
        .toLowerCase()
      return terms.every((term) => haystack.includes(term))
    })
  }, [entries, query])

  const grouped = useMemo(() => {
    const groups: Array<{ collectionId: string; collectionName: string; items: Array<{ entry: RequestWithLocation; flatIndex: number }> }> = []
    const byId = new Map<string, { collectionId: string; collectionName: string; items: Array<{ entry: RequestWithLocation; flatIndex: number }> }>()
    filtered.forEach((entry, flatIndex) => {
      let group = byId.get(entry.collectionId)
      if (!group) {
        group = { collectionId: entry.collectionId, collectionName: entry.collectionName, items: [] }
        byId.set(entry.collectionId, group)
        groups.push(group)
      }
      group.items.push({ entry, flatIndex })
    })
    return groups
  }, [filtered])

  useEffect(() => {
    if (!open) return
    setQuery('')
    const currentIdx = entries.findIndex((entry) => entry.request.id === value)
    setHighlightIdx(currentIdx >= 0 ? currentIdx : 0)
    window.setTimeout(() => searchRef.current?.focus(), 0)

    function handlePointerDown(event: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', handlePointerDown)
    return () => window.removeEventListener('mousedown', handlePointerDown)
  }, [open, entries, value])

  useEffect(() => {
    if (highlightIdx >= filtered.length) {
      setHighlightIdx(0)
    }
  }, [filtered.length, highlightIdx])

  function selectRequest(id: string) {
    onChange(id)
    setOpen(false)
  }

  return (
    <div className="seq-target-picker" ref={rootRef}>
      <button
        type="button"
        id="seq-target-request"
        className={`seq-target-trigger ${open ? 'is-open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((cur) => !cur)}
      >
        {selectedEntry ? (
          <div className="seq-target-trigger-main">
            <span className={`method-badge method-${selectedEntry.request.method.toLowerCase()}`}>
              {selectedEntry.request.method}
            </span>
            <div className="seq-target-trigger-text">
              <strong>{selectedEntry.request.name || 'Untitled request'}</strong>
              <small>{selectedEntry.request.url || 'No URL'}</small>
            </div>
          </div>
        ) : (
          <div className="seq-target-trigger-main">
            <span className="method-badge method-delete">MISS</span>
            <div className="seq-target-trigger-text">
              <strong>Missing request</strong>
              <small>Choose a saved request</small>
            </div>
          </div>
        )}
        <span className="seq-target-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>

      {open && (
        <div
          className="seq-target-popover"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              setOpen(false)
            } else if (event.key === 'ArrowDown') {
              event.preventDefault()
              if (filtered.length > 0) setHighlightIdx((idx) => (idx + 1) % filtered.length)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              if (filtered.length > 0) setHighlightIdx((idx) => (idx - 1 + filtered.length) % filtered.length)
            } else if (event.key === 'Enter' && filtered[highlightIdx]) {
              event.preventDefault()
              selectRequest(filtered[highlightIdx].request.id)
            }
          }}
        >
          <div className="seq-target-search-wrap">
            <input
              ref={searchRef}
              aria-label="Search target requests"
              placeholder="Search collection, folder, method, name, or URL…"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setHighlightIdx(0)
              }}
            />
          </div>
          <div className="seq-target-options" role="listbox" aria-label="Available requests">
            {grouped.length === 0 ? (
              <div className="seq-target-empty">No requests match &ldquo;{query}&rdquo;.</div>
            ) : (
              grouped.map((group) => (
                <div className="seq-target-group" key={group.collectionId}>
                  <div className="seq-target-group-label">
                    <span>{group.collectionName}</span>
                    <small>{group.items.length}</small>
                  </div>
                  {group.items.map(({ entry, flatIndex }) => {
                    const isSelected = entry.request.id === value
                    const isHighlighted = flatIndex === highlightIdx
                    return (
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        key={entry.request.id}
                        className={`seq-target-option ${isSelected ? 'is-selected' : ''} ${isHighlighted ? 'is-highlighted' : ''}`}
                        onMouseEnter={() => setHighlightIdx(flatIndex)}
                        onClick={() => selectRequest(entry.request.id)}
                      >
                        <span className={`method-badge method-${entry.request.method.toLowerCase()}`}>
                          {entry.request.method}
                        </span>
                        <div className="seq-target-option-text">
                          <div className="seq-target-option-row">
                            <strong>{entry.request.name || 'Untitled request'}</strong>
                            {entry.folderPath.length > 0 && (
                              <span className="seq-target-folder-tag">{entry.folderPath.join(' / ')}</span>
                            )}
                          </div>
                          <small>{entry.request.url || 'No URL'}</small>
                        </div>
                      </button>
                    )
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
}

const SEQ_INSPECTOR_WIDTH_KEY = 'perseid-seq-inspector-width'
const DEFAULT_INSPECTOR_WIDTH = 400
const MIN_INSPECTOR_WIDTH = 320
const MAX_INSPECTOR_WIDTH = 680

function loadInspectorWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_INSPECTOR_WIDTH
  try {
    const raw = Number(window.localStorage.getItem(SEQ_INSPECTOR_WIDTH_KEY))
    if (Number.isFinite(raw) && raw >= MIN_INSPECTOR_WIDTH && raw <= MAX_INSPECTOR_WIDTH) {
      return raw
    }
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_INSPECTOR_WIDTH
}

function PhaseIcon({ state }: { state: LiveStepState }) {
  const { phase } = state
  if (phase === 'running') {
    return <span className="seq-spinner" aria-label="Running" />
  }
  if (phase === 'waiting') {
    return <span className="seq-phase-tag is-waiting">Wait {state.delayMs ?? 0}ms</span>
  }
  if (phase === 'retrying') {
    return (
      <span className="seq-phase-tag is-retrying">
        Retry {state.attempt ?? 2}/{state.maxAttempts ?? 2}
      </span>
    )
  }
  if (phase === 'polling') {
    return (
      <span className="seq-phase-tag is-retrying">
        Poll {state.attempt ?? 2}/{state.maxAttempts ?? 2}
      </span>
    )
  }
  if (phase === 'prompting') {
    return <span className="seq-phase-tag is-prompting">Input…</span>
  }
  if (phase === 'passed') {
    return (
      <svg className="seq-phase-svg is-passed" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-label="Passed">
        <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
      </svg>
    )
  }
  if (phase === 'failed') {
    return (
      <svg className="seq-phase-svg is-failed" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-label="Failed">
        <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
      </svg>
    )
  }
  if (phase === 'skipped' || phase === 'cancelled') {
    return <span className="seq-phase-tag is-muted">{phase}</span>
  }
  return null
}

function FlowConnector({ state }: { state: 'idle' | 'active' | 'passed' | 'failed' }) {
  return (
    <div className={`seq-edge is-${state}`} aria-hidden="true">
      <svg width="44" height="24" viewBox="0 0 44 24" fill="none">
        <line className="seq-edge-track" x1="0" y1="12" x2="36" y2="12" strokeWidth="2" />
        {state === 'active' && (
          <line className="seq-edge-pulse" x1="0" y1="12" x2="36" y2="12" strokeWidth="2" strokeDasharray="6 6" />
        )}
        <path className="seq-edge-arrow" d="M33 7.5L39 12L33 16.5" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  )
}

export function SequencesView({
  sequences,
  collections,
  activeEnvironment,
  isActive = true,
  onChange,
  onRun,
  onCancel,
  onSaveWorkspace,
  onOpenReports,
  onOpenRequest
}: SequencesViewProps) {
  const [selectedId, setSelectedId] = useState<string | null>(sequences[0]?.id ?? null)
  const [activeStepId, setActiveStepId] = useState<string | null>(null)
  const [dragStepId, setDragStepId] = useState<string | null>(null)
  const [dropStepId, setDropStepId] = useState<string | null>(null)
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('general')
  const [running, setRunning] = useState(false)
  const [runId, setRunId] = useState<string | null>(null)
  const [liveSteps, setLiveSteps] = useState<Record<string, LiveStepState>>({})
  const [liveBanner, setLiveBanner] = useState<string | null>(null)
  const [lastReport, setLastReport] = useState<RunReport | null>(null)
  const [completionModalReport, setCompletionModalReport] = useState<RunReport | null>(null)
  const [runError, setRunError] = useState<string | null>(null)
  const [showDataDrawer, setShowDataDrawer] = useState(false)
  const [showLoadDrawer, setShowLoadDrawer] = useState(false)
  const [loadConcurrency, setLoadConcurrency] = useState(5)
  const [loadIterations, setLoadIterations] = useState(25)
  const [loadThinkMs, setLoadThinkMs] = useState(0)
  const [loadRunning, setLoadRunning] = useState(false)
  const [loadRunId, setLoadRunId] = useState<string | null>(null)
  const [loadProgress, setLoadProgress] = useState<SequenceLoadProgressEvent | null>(null)
  const [loadResult, setLoadResult] = useState<SequenceLoadTestResult | null>(null)
  const [loadCopied, setLoadCopied] = useState(false)
  const [dataBySequence, setDataBySequence] = useState<Record<string, SequenceDataDraft>>(() => loadStoredDataDrafts())
  const [dataFileError, setDataFileError] = useState<string | null>(null)
  const [loadingDataFile, setLoadingDataFile] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<DeleteConfirmationTarget | null>(null)
  const [inspectorWidth, setInspectorWidth] = useState<number>(() => loadInspectorWidth())
  const [resizingInspector, setResizingInspector] = useState(false)
  const [varFilter, setVarFilter] = useState('')
  const [copiedVarKey, setCopiedVarKey] = useState<string | null>(null)
  const dataFileInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(SEQ_INSPECTOR_WIDTH_KEY, String(inspectorWidth))
    } catch {
      // Ignore storage write errors
    }
  }, [inspectorWidth])

  useEffect(() => {
    if (sequences.length === 0) {
      if (selectedId !== null) setSelectedId(null)
      return
    }
    if (!selectedId || !sequences.some((entry) => entry.id === selectedId)) {
      setSelectedId(sequences[0].id)
    }
  }, [sequences, selectedId])

  useEffect(() => {
    saveStoredDataDrafts(dataBySequence)
  }, [dataBySequence])

  const activeDraftKey = selectedId ?? '__default__'
  const activeDataDraft = dataBySequence[activeDraftKey] ?? EMPTY_DATA_DRAFT
  const dataInput = activeDataDraft.dataInput
  const loadedFileName = activeDataDraft.loadedFileName ?? null
  const loadedDataFile = activeDataDraft.loadedDataFile

  function updateActiveDataDraft(updater: (current: SequenceDataDraft) => SequenceDataDraft) {
    setDataBySequence((prev) => {
      const current = prev[activeDraftKey] ?? EMPTY_DATA_DRAFT
      const nextDraft = updater(current)
      if (!nextDraft.dataInput && !nextDraft.loadedDataFile) {
        if (!(activeDraftKey in prev)) return prev
        const { [activeDraftKey]: _removed, ...rest } = prev
        return rest
      }
      return { ...prev, [activeDraftKey]: nextDraft }
    })
  }

  function clearDataRun() {
    setDataFileError(null)
    updateActiveDataDraft(() => EMPTY_DATA_DRAFT)
    if (dataFileInputRef.current) {
      dataFileInputRef.current.value = ''
    }
  }

  const parsedData = useMemo(() => {
    if (!dataInput.trim()) return { table: null, error: null }
    try {
      return { table: parseSequenceDataInput(dataInput), error: null }
    } catch (reason) {
      return { table: null, error: reason instanceof Error ? reason.message : 'Invalid data format.' }
    }
  }, [dataInput])

  const batchRowCount = loadedDataFile ? loadedDataFile.rowCount : (parsedData.table?.rows.length ?? 0)
  const batchColumns = loadedDataFile ? loadedDataFile.columns : (parsedData.table?.columns ?? [])
  const batchFormat = loadedDataFile ? loadedDataFile.format : parsedData.table?.format
  const batchReady = batchRowCount > 0
  const hasAnyBatchData = Boolean(dataInput || loadedDataFile || dataFileError)
  const batchError = dataFileError ?? parsedData.error

  async function handleLoadDataFile() {
    if (loadingDataFile) return
    if (window.perseid?.pickDataFile) {
      setLoadingDataFile(true)
      setDataFileError(null)
      try {
        const result = await window.perseid.pickDataFile()
        if (result.cancelled) return
        if (result.error) {
          setDataFileError(result.error)
          return
        }
        if (result.inlineText !== undefined) {
          updateActiveDataDraft(() => ({
            dataInput: result.inlineText ?? '',
            loadedFileName: result.fileName ?? null,
            loadedDataFile: null
          }))
          return
        }
        if (result.filePath && result.rowCount && result.format) {
          updateActiveDataDraft(() => ({
            dataInput: '',
            loadedFileName: result.fileName ?? result.filePath ?? null,
            loadedDataFile: {
              filePath: result.filePath!,
              fileName: result.fileName ?? result.filePath!,
              sizeBytes: result.sizeBytes ?? 0,
              format: result.format!,
              columns: result.columns ?? [],
              rowCount: result.rowCount!,
              preview: result.preview ?? ''
            }
          }))
        }
      } catch (reason) {
        setDataFileError(reason instanceof Error ? reason.message : 'Unable to load data file.')
      } finally {
        setLoadingDataFile(false)
      }
      return
    }
    dataFileInputRef.current?.click()
  }

  const requestEntries = useMemo(() => flattenRequestsWithLocation(collections), [collections])
  const requests = useMemo(() => requestEntries.map((entry) => entry.request), [requestEntries])
  const selected = sequences.find((sequence) => sequence.id === selectedId)
  const requestEntryById = useMemo(
    () => new Map(requestEntries.map((entry) => [entry.request.id, entry])),
    [requestEntries]
  )
  const requestById = useMemo(
    () => new Map(requestEntries.map((entry) => [entry.request.id, entry.request])),
    [requestEntries]
  )
  const activeStepIndex = selected ? selected.steps.findIndex((step) => step.id === activeStepId) : -1
  const activeStep = activeStepIndex >= 0 && selected ? selected.steps[activeStepIndex] : null
  const activeRequestEntry = activeStep ? requestEntryById.get(activeStep.requestId) : undefined
  const activeStepReport: StepReport | undefined = activeStep
    ? [...(lastReport?.steps ?? [])].reverse().find((entry) => entry.stepId === activeStep.id)
    : undefined

  useEffect(() => {
    if (!window.perseid?.onSequenceProgress) return
    const unsubscribe = window.perseid.onSequenceProgress((progress: SequenceStepProgressEvent) => {
      if (!runId || progress.runId !== runId) return
      setLiveSteps((current) => ({
        ...current,
        [progress.stepId]: {
          phase: progress.phase,
          attempt: progress.attempt,
          maxAttempts: progress.maxAttempts,
          delayMs: progress.delayMs,
          durationMs: progress.durationMs,
          httpStatus: progress.httpStatus,
          error: progress.error
        }
      }))
      const iterPrefix = progress.iterationIndex !== undefined && progress.totalIterations
        ? `Row ${progress.iterationIndex + 1}/${progress.totalIterations} · `
        : ''
      if (progress.phase === 'waiting') {
        setLiveBanner(`${iterPrefix}Waiting ${progress.delayMs ?? 0} ms before step ${progress.stepIndex + 1}…`)
      } else if (progress.phase === 'retrying') {
        setLiveBanner(`${iterPrefix}Retrying step ${progress.stepIndex + 1} (attempt ${progress.attempt ?? 2}/${progress.maxAttempts ?? 2})…`)
      } else if (progress.phase === 'polling') {
        setLiveBanner(`${iterPrefix}Polling step ${progress.stepIndex + 1} (attempt ${progress.attempt ?? 2}/${progress.maxAttempts ?? 2})…`)
      } else if (progress.phase === 'running') {
        setLiveBanner(`${iterPrefix}Running step ${progress.stepIndex + 1} of ${progress.totalSteps}…`)
      } else if (progress.phase === 'prompting') {
        setLiveBanner(`${iterPrefix}Waiting for input on step ${progress.stepIndex + 1} of ${progress.totalSteps}…`)
      }
    })
    return unsubscribe
  }, [runId])

  useEffect(() => {
    if (!window.perseid?.onSequenceLoadProgress) return
    const unsubscribe = window.perseid.onSequenceLoadProgress((ev) => {
      if (!loadRunId || ev.runId !== loadRunId) return
      setLoadProgress(ev)
    })
    return unsubscribe
  }, [loadRunId])

  async function runLoadBenchmark() {
    if (!selected || selected.steps.length === 0 || loadRunning || running) return
    if (!window.perseid?.runSequenceLoadTest) {
      setRunError('Load benchmark runner requires the Perseid desktop app.')
      return
    }
    const id = createId()
    setLoadRunId(id)
    setLoadRunning(true)
    setRunError(null)
    setLoadProgress(null)
    setLoadResult(null)
    try {
      if (onSaveWorkspace) {
        await onSaveWorkspace()
      }
      const res = await window.perseid.runSequenceLoadTest({
        runId: id,
        sequenceId: selected.id,
        concurrency: loadConcurrency,
        iterations: loadIterations,
        thinkTimeMs: loadThinkMs
      })
      setLoadResult(res)
    } catch (reason) {
      setRunError(reason instanceof Error ? reason.message : 'Unable to run load test.')
    } finally {
      setLoadRunId(null)
      setLoadRunning(false)
    }
  }

  function copyLoadMarkdown() {
    if (!loadResult || typeof navigator === 'undefined' || !navigator.clipboard) return
    const lines = [
      `# Load Benchmark: ${loadResult.sequenceName}`,
      '',
      `- **Concurrency:** ${loadResult.concurrency} VUs | **Runs:** ${loadResult.completedIterations}/${loadResult.iterations} | **Duration:** ${loadResult.durationMs} ms`,
      `- **RPS:** ${loadResult.rps} req/s | **Requests:** ${loadResult.totalRequests} | **Error rate:** ${loadResult.errorRate}%`,
      `- **Latency:** min ${loadResult.minMs} ms · avg ${loadResult.avgMs} ms · **p50 ${loadResult.p50Ms} ms** · **p95 ${loadResult.p95Ms} ms** · **p99 ${loadResult.p99Ms} ms** · max ${loadResult.maxMs} ms`,
      '',
      '| Step | Reqs | Errors | Avg | p50 | p95 | p99 | Max |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      ...loadResult.steps.map(
        (s) => `| ${s.method ? `${s.method} ` : ''}${s.requestName} | ${s.count} | ${s.failed} (${s.errorRate}%) | ${s.avgMs} ms | ${s.p50Ms} ms | ${s.p95Ms} ms | ${s.p99Ms} ms | ${s.maxMs} ms |`
      )
    ]
    void navigator.clipboard.writeText(lines.join('\n')).then(() => {
      setLoadCopied(true)
      window.setTimeout(() => setLoadCopied(false), 1400)
    })
  }

  function addSequence() {
    const sequence = createSequence()
    onChange((draft) => { draft.push(sequence) })
    setSelectedId(sequence.id)
    setActiveStepId(null)
    setLastReport(null)
    setLiveSteps({})
    setRunError(null)
  }

  function editSequence(mutator: (sequence: SequenceDefinition) => void) {
    if (!selected) return
    onChange((draft) => {
      const sequence = draft.find((entry) => entry.id === selected.id)
      if (sequence) mutator(sequence)
    })
  }

  function editStep(stepId: string, mutator: (step: SequenceStep) => void) {
    editSequence((sequence) => {
      const step = sequence.steps.find((entry) => entry.id === stepId)
      if (step) mutator(step)
    })
  }

  function editAssertion(stepId: string, assertionId: string, mutator: (assertion: Assertion) => Assertion) {
    editStep(stepId, (step) => {
      const index = step.assertions.findIndex((entry) => entry.id === assertionId)
      if (index >= 0) step.assertions[index] = mutator(step.assertions[index])
    })
  }

  function addStep() {
    if (!selected || requests.length === 0) return
    const step = createSequenceStep(requests[0].id)
    editSequence((sequence) => { sequence.steps.push(step) })
    setActiveStepId(step.id)
    setInspectorTab('general')
  }

  function duplicateStep(index: number) {
    if (!selected) return
    const source = selected.steps[index]
    if (!source) return
    const copy = cloneSequenceStep(source)
    editSequence((sequence) => {
      sequence.steps.splice(index + 1, 0, copy)
    })
    setActiveStepId(copy.id)
  }

  function collectSeedVariablesBefore(stepIndex: number): Record<string, string> {
    if (!selected || !lastReport || stepIndex <= 0) return {}
    const priorStepIds = new Set(selected.steps.slice(0, stepIndex).map((entry) => entry.id))
    const seed: Record<string, string> = {}
    for (const stepReport of lastReport.steps ?? []) {
      if (!priorStepIds.has(stepReport.stepId)) continue
      for (const ext of stepReport.extractions ?? []) {
        if (!ext.success || ext.redacted || ext.value === undefined) continue
        seed[ext.variable] = typeof ext.value === 'string'
          ? ext.value
          : ext.value === null
            ? ''
            : JSON.stringify(ext.value)
      }
    }
    return seed
  }

  async function runSequence(
    useDataBatch = false,
    range?: { startStepIndex: number; endStepIndex?: number }
  ) {
    if (!selected || selected.steps.length === 0 || running) return
    const isPartialRun = Boolean(range)
    const filePath = !isPartialRun && useDataBatch ? loadedDataFile?.filePath : undefined
    const rows = !isPartialRun && useDataBatch && !filePath ? parsedData.table?.rows : undefined
    if (!isPartialRun && useDataBatch && !filePath && (!rows || rows.length === 0)) {
      setRunError(batchError ?? 'Provide at least one CSV or JSON row to run a data batch.')
      return
    }
    const id = createId()
    const seedVariables = range ? collectSeedVariablesBefore(range.startStepIndex) : undefined
    const initialStates: Record<string, LiveStepState> = isPartialRun ? { ...liveSteps } : {}
    selected.steps.forEach((step, idx) => {
      const inRange =
        !range ||
        (idx >= range.startStepIndex && (range.endStepIndex === undefined || idx <= range.endStepIndex))
      if (inRange) {
        initialStates[step.id] = { phase: 'idle' }
      }
    })
    setRunId(id)
    setRunning(true)
    setRunError(null)
    if (!isPartialRun) {
      setLastReport(null)
    }
    setCompletionModalReport(null)
    setLiveSteps(initialStates)
    const rangeLabel = range
      ? range.endStepIndex === range.startStepIndex
        ? `Running step ${range.startStepIndex + 1}…`
        : `Running from step ${range.startStepIndex + 1} of ${selected.steps.length}…`
      : useDataBatch
        ? `Starting batch run (${batchRowCount.toLocaleString()} rows × ${selected.steps.length} steps)…`
        : `Starting sequence (${selected.steps.length} steps)…`
    setLiveBanner(rangeLabel)

    try {
      const runOptions: SequenceRunRangeOptions | undefined = range
        ? {
            startStepIndex: range.startStepIndex,
            ...(range.endStepIndex !== undefined ? { endStepIndex: range.endStepIndex } : {}),
            ...(seedVariables && Object.keys(seedVariables).length > 0 ? { seedVariables } : {})
          }
        : undefined
      const report = await onRun(selected.id, id, rows, filePath, runOptions)
      if (isPartialRun && range) {
        setLastReport((prev) => {
          if (!prev) return report
          const updatedById = new Map<string, StepReport>()
          for (const prevStep of prev.steps ?? []) {
            updatedById.set(prevStep.stepId, prevStep)
          }
          selected.steps.forEach((step, idx) => {
            const inRange = idx >= range.startStepIndex && (range.endStepIndex === undefined || idx <= range.endStepIndex)
            if (!inRange) return
            const nextStep = (report.steps ?? []).find((entry) => entry.stepId === step.id)
            if (nextStep) updatedById.set(step.id, nextStep)
          })
          return {
            ...report,
            steps: selected.steps
              .map((step) => updatedById.get(step.id))
              .filter((entry): entry is StepReport => Boolean(entry))
          }
        })
        setLiveSteps((prev) => {
          const merged = { ...prev }
          selected.steps.forEach((step, idx) => {
            const inRange = idx >= range.startStepIndex && (range.endStepIndex === undefined || idx <= range.endStepIndex)
            if (!inRange) return
            const stepReport = (report.steps ?? []).find((entry) => entry.stepId === step.id)
            if (stepReport) {
              merged[stepReport.stepId] = {
                phase: stepReport.status,
                attempt: stepReport.attempts,
                durationMs: stepReport.durationMs,
                httpStatus: stepReport.response?.status,
                error: stepReport.error
              }
            }
          })
          return merged
        })
        setInspectorTab('result')
      } else {
        setLastReport(report)
        const finalStates: Record<string, LiveStepState> = {}
        for (const stepReport of report.steps ?? []) {
          finalStates[stepReport.stepId] = {
            phase: stepReport.status,
            attempt: stepReport.attempts,
            durationMs: stepReport.durationMs,
            httpStatus: stepReport.response?.status,
            error: stepReport.error
          }
        }
        setLiveSteps(finalStates)
        setCompletionModalReport(report)
      }
    } catch (error) {
      setRunError(error instanceof Error ? error.message : 'Unable to run sequence.')
    } finally {
      setRunId(null)
      setRunning(false)
      setLiveBanner(null)
    }
  }

  function confirmDeleteSequence(target: DeleteConfirmationTarget) {
    setPendingDelete(null)
    const deletedId = target.id
    onChange((draft) => {
      const index = draft.findIndex((entry) => entry.id === deletedId)
      if (index >= 0) draft.splice(index, 1)
    })
    setDataBySequence((prev) => {
      if (!(deletedId in prev)) return prev
      const { [deletedId]: _removed, ...rest } = prev
      return rest
    })
    setSelectedId(null)
    setActiveStepId(null)
    setLastReport(null)
  }

  function stepState(stepId: string): LiveStepState {
    if (liveSteps[stepId]) return liveSteps[stepId]
    const fromReport = [...(lastReport?.steps ?? [])].reverse().find((entry) => entry.stepId === stepId)
    if (fromReport) {
      return {
        phase: fromReport.status,
        attempt: fromReport.attempts,
        durationMs: fromReport.durationMs,
        httpStatus: fromReport.response?.status,
        error: fromReport.error
      }
    }
    return { phase: 'idle' }
  }

  function edgeState(stepId: string): 'idle' | 'active' | 'passed' | 'failed' {
    const phase = stepState(stepId).phase
    if (phase === 'running' || phase === 'waiting' || phase === 'retrying' || phase === 'polling' || phase === 'prompting') return 'active'
    if (phase === 'passed') return 'passed'
    if (phase === 'failed') return 'failed'
    return 'idle'
  }

  return (
    <div className="workspace-grid sequence-workspace">
      <section className="collection-panel">
        <div className="panel-heading">
          <div><h2>Sequences <span className="count-badge">{sequences.length}</span></h2></div>
          <button type="button" className="button button-small" onClick={addSequence}>+ New</button>
        </div>
        <div className="sequence-list">
          {sequences.length === 0 ? (
            <div className="empty-state compact">
              <strong>No sequences yet</strong>
              <p>Chain saved requests in a visual flow and inspect each step.</p>
            </div>
          ) : sequences.map((sequence) => (
            <button
              type="button"
              className={`sequence-row ${selectedId === sequence.id ? 'selected' : ''}`}
              aria-current={selectedId === sequence.id ? 'true' : undefined}
              key={sequence.id}
              onClick={() => {
                setSelectedId(sequence.id)
                setActiveStepId(null)
                setLastReport(null)
                setLiveSteps({})
                setRunError(null)
              }}
            >
              <strong>{sequence.name}</strong>
              <small>{sequence.steps.length} {sequence.steps.length === 1 ? 'step' : 'steps'}</small>
            </button>
          ))}
        </div>
      </section>

      <section className="editor-panel seq-workbench-panel">
        {!selected ? (
          <div className="empty-state">
            <h2>Select a sequence</h2>
            <p>Build a node-by-node API workflow, click any box to edit details, and watch each step execute live.</p>
          </div>
        ) : (
          <div className="seq-flow-shell">
            <header className="seq-toolbar">
              <div className="seq-toolbar-identity">
                <input
                  aria-label="Sequence name"
                  className="seq-name-input"
                  value={selected.name}
                  placeholder="Sequence name"
                  onChange={(event) => {
                    const value = event.target.value
                    editSequence((sequence) => { sequence.name = value })
                  }}
                />
                <input
                  aria-label="Sequence description"
                  className="seq-desc-input"
                  value={selected.description ?? ''}
                  placeholder="Add flow note…"
                  onChange={(event) => {
                    const value = event.target.value
                    editSequence((sequence) => { sequence.description = value })
                  }}
                />
              </div>

              <div className="button-row">
                {running && liveBanner && (
                  <span className="seq-live-pill" role="status">
                    <span className="seq-spinner" aria-hidden="true" />
                    {liveBanner}
                  </span>
                )}
                {!running && lastReport && (
                  <button
                    type="button"
                    className={`run-status run-${lastReport.status} seq-summary-chip`}
                    title="Open run summary pop-up"
                    onClick={() => setCompletionModalReport(lastReport)}
                  >
                    {lastReport.status} ({(lastReport.durationMs ?? 0).toFixed(0)} ms)
                  </button>
                )}
                {running ? (
                  <button type="button" className="button button-small button-danger" onClick={() => runId && onCancel(runId)}>
                    Cancel run
                  </button>
                ) : (
                  <button
                    type="button"
                    className="button button-small"
                    disabled={selected.steps.length === 0}
                    onClick={() => { void runSequence() }}
                  >
                    Run flow
                  </button>
                )}
                <div className={`seq-data-trigger-group ${hasAnyBatchData ? 'has-data' : ''}`}>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    aria-expanded={showDataDrawer}
                    onClick={() => {
                      setShowDataDrawer((current) => !current)
                      setShowLoadDrawer(false)
                    }}
                  >
                    {batchReady ? `Data (${batchRowCount.toLocaleString()})` : 'Data run'}
                  </button>
                  {hasAnyBatchData && (
                    <button
                      type="button"
                      className="button button-small button-secondary seq-data-quick-clear"
                      disabled={running}
                      aria-label="Remove CSV or JSON batch data"
                      title="Remove CSV/JSON data"
                      onClick={clearDataRun}
                    >
                      ×
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className={`button button-small ${showLoadDrawer || loadRunning ? '' : 'button-secondary'}`}
                  aria-expanded={showLoadDrawer}
                  onClick={() => {
                    setShowLoadDrawer((current) => !current)
                    setShowDataDrawer(false)
                  }}
                >
                  {loadRunning && loadProgress
                    ? `Load (${loadProgress.completedIterations}/${loadProgress.totalIterations})`
                    : 'Load test'}
                </button>
                <button
                  type="button"
                  className="button button-small button-secondary"
                  disabled={requests.length === 0}
                  onClick={addStep}
                >
                  + Add step
                </button>
                <button
                  type="button"
                  className="button button-small button-danger"
                  onClick={() => {
                    const stepCount = selected.steps.length
                    setPendingDelete({
                      kind: 'sequence',
                      id: selected.id,
                      name: selected.name,
                      detail: stepCount > 0
                        ? `This will permanently remove this sequence and its ${stepCount} ${stepCount === 1 ? 'step' : 'steps'} (saved requests in Collections are not affected).`
                        : 'This empty sequence will be permanently removed from your workspace.'
                    })
                  }}
                >
                  Delete
                </button>
              </div>
            </header>

            {showDataDrawer && (
              <section className="seq-data-drawer" aria-label="Data-driven batch run">
                <div className="seq-data-head">
                  <div>
                    <strong>Data-driven batch run (CSV or JSON)</strong>
                    <small>Each row runs the full sequence with its columns available as {'{{column}}'} variables. Saved automatically across menu switches.</small>
                  </div>
                  <div className="button-row">
                    <input
                      ref={dataFileInputRef}
                      type="file"
                      accept=".csv,.json,text/csv,application/json"
                      hidden
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        if (!file) return
                        setDataFileError(null)
                        void file.text()
                          .then((text) => {
                            updateActiveDataDraft(() => ({
                              dataInput: text,
                              loadedFileName: file.name,
                              loadedDataFile: null
                            }))
                          })
                          .catch(() => setDataFileError('Unable to read the selected file.'))
                        event.target.value = ''
                      }}
                    />
                    <button
                      type="button"
                      className="button button-small button-secondary"
                      disabled={loadingDataFile || running}
                      onClick={() => { void handleLoadDataFile() }}
                    >
                      {loadingDataFile ? 'Loading…' : 'Load file'}
                    </button>
                    <button
                      type="button"
                      className="button button-small button-secondary"
                      disabled={running}
                      onClick={() => {
                        setDataFileError(null)
                        updateActiveDataDraft(() => ({
                          dataInput: SAMPLE_DATA_CSV,
                          loadedFileName: null,
                          loadedDataFile: null
                        }))
                      }}
                    >
                      Sample CSV
                    </button>
                    {hasAnyBatchData && (
                      <button
                        type="button"
                        className="button button-small button-danger"
                        disabled={running}
                        onClick={clearDataRun}
                      >
                        Remove data
                      </button>
                    )}
                    <button
                      type="button"
                      className="button button-small"
                      disabled={running || selected.steps.length === 0 || !batchReady}
                      onClick={() => { void runSequence(true) }}
                    >
                      {batchReady ? `Run batch (${batchRowCount.toLocaleString()} rows)` : 'Run batch'}
                    </button>
                  </div>
                </div>
                {loadedDataFile ? (
                  <div className="seq-data-file-card">
                    <div className="seq-data-file-head">
                      <div className="seq-data-file-info">
                        <strong>{loadedDataFile.fileName}</strong>
                        <span>
                          {formatDataFileSize(loadedDataFile.sizeBytes)} · Streamed from disk (large file mode)
                        </span>
                      </div>
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        disabled={running}
                        onClick={clearDataRun}
                      >
                        Remove file
                      </button>
                    </div>
                    {loadedDataFile.preview && (
                      <pre className="seq-data-file-preview">{loadedDataFile.preview}</pre>
                    )}
                  </div>
                ) : (
                  <>
                    {loadedFileName && dataInput && (
                      <div className="seq-data-inline-file-bar">
                        <span>
                          Loaded from <strong>{loadedFileName}</strong>
                        </span>
                        <button
                          type="button"
                          className="button button-small button-secondary"
                          disabled={running}
                          onClick={clearDataRun}
                        >
                          Remove file
                        </button>
                      </div>
                    )}
                    <textarea
                      aria-label="CSV or JSON batch data"
                      className="script-input seq-data-textarea"
                      rows={4}
                      spellCheck={false}
                      placeholder={'email,role\nalice@example.com,admin\nbob@example.com,member\n\nor JSON array: [{"email":"alice@example.com","role":"admin"}]'}
                      value={dataInput}
                      onChange={(event) => {
                        const value = event.target.value
                        setDataFileError(null)
                        updateActiveDataDraft((current) => ({
                          dataInput: value,
                          loadedFileName: value ? current.loadedFileName : null,
                          loadedDataFile: null
                        }))
                      }}
                    />
                  </>
                )}
                {batchError ? (
                  <div className="request-error" role="alert">{batchError}</div>
                ) : batchReady && batchFormat ? (
                  <div className="seq-data-meta">
                    <span>
                      Parsed {batchRowCount.toLocaleString()} {batchRowCount === 1 ? 'row' : 'rows'} ({batchFormat.toUpperCase()})
                    </span>
                    <div className="seq-data-cols">
                      {batchColumns.map((col) => (
                        <code key={col}>{`{{${col}}}`}</code>
                      ))}
                    </div>
                  </div>
                ) : null}
              </section>
            )}

            {showLoadDrawer && (
              <section className="seq-load-drawer" aria-label="Mini load benchmark runner">
                <div className="seq-load-head">
                  <div>
                    <strong>Mini Load / Benchmark Runner</strong>
                    <small>Run this sequence concurrently with Go goroutines and measure RPS, error rate, and p50/p95/p99 latency.</small>
                  </div>
                  <div className="seq-load-controls">
                    <label className="seq-load-field">
                      <span>Virtual users</span>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={loadConcurrency}
                        disabled={loadRunning}
                        onChange={(event) => {
                          const v = event.target.valueAsNumber
                          if (!Number.isNaN(v)) setLoadConcurrency(Math.max(1, Math.min(50, Math.round(v))))
                        }}
                      />
                    </label>
                    <label className="seq-load-field">
                      <span>Total runs</span>
                      <input
                        type="number"
                        min={1}
                        max={1000}
                        value={loadIterations}
                        disabled={loadRunning}
                        onChange={(event) => {
                          const v = event.target.valueAsNumber
                          if (!Number.isNaN(v)) setLoadIterations(Math.max(1, Math.min(1000, Math.round(v))))
                        }}
                      />
                    </label>
                    <label className="seq-load-field">
                      <span>Think (ms)</span>
                      <input
                        type="number"
                        min={0}
                        max={10000}
                        step={50}
                        value={loadThinkMs}
                        disabled={loadRunning}
                        onChange={(event) => {
                          const v = event.target.valueAsNumber
                          if (!Number.isNaN(v)) setLoadThinkMs(Math.max(0, Math.min(10000, Math.round(v))))
                        }}
                      />
                    </label>
                    {loadRunning ? (
                      <button
                        type="button"
                        className="button button-small button-danger"
                        onClick={() => loadRunId && onCancel(loadRunId)}
                      >
                        Stop
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="button button-small"
                        disabled={running || selected.steps.length === 0}
                        onClick={() => { void runLoadBenchmark() }}
                      >
                        Run benchmark
                      </button>
                    )}
                    {loadResult && !loadRunning && (
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        onClick={copyLoadMarkdown}
                      >
                        {loadCopied ? 'Copied MD' : 'Copy Markdown'}
                      </button>
                    )}
                  </div>
                </div>

                {loadRunning && loadProgress && (
                  <div className="seq-load-progress-wrap" role="status">
                    <div className="seq-load-progress-bar">
                      <div
                        className="seq-load-progress-fill"
                        style={{
                          width: `${Math.min(100, Math.round((loadProgress.completedIterations / Math.max(1, loadProgress.totalIterations)) * 100))}%`
                        }}
                      />
                    </div>
                    <div className="seq-load-progress-stats">
                      <span>{loadProgress.completedIterations} / {loadProgress.totalIterations} runs</span>
                      <span>{loadProgress.currentRps} req/s</span>
                      <span>p50 {loadProgress.p50Ms} ms · p95 {loadProgress.p95Ms} ms · p99 {loadProgress.p99Ms} ms</span>
                      <span>{loadProgress.failedRequests} errors</span>
                    </div>
                  </div>
                )}

                {loadResult && !loadRunning && (
                  <div className="seq-load-results">
                    <div className="seq-load-kpis">
                      <div className="seq-load-kpi">
                        <small>Throughput</small>
                        <strong>{loadResult.rps} <span className="kpi-unit">req/s</span></strong>
                      </div>
                      <div className="seq-load-kpi">
                        <small>p50 latency</small>
                        <strong>{loadResult.p50Ms} <span className="kpi-unit">ms</span></strong>
                      </div>
                      <div className="seq-load-kpi">
                        <small>p95 latency</small>
                        <strong>{loadResult.p95Ms} <span className="kpi-unit">ms</span></strong>
                      </div>
                      <div className="seq-load-kpi">
                        <small>p99 latency</small>
                        <strong>{loadResult.p99Ms} <span className="kpi-unit">ms</span></strong>
                      </div>
                      <div className="seq-load-kpi">
                        <small>Avg / Max</small>
                        <strong>{loadResult.avgMs} / {loadResult.maxMs} <span className="kpi-unit">ms</span></strong>
                      </div>
                      <div className={`seq-load-kpi ${loadResult.errorRate > 0 ? 'is-bad' : 'is-ok'}`}>
                        <small>Error rate</small>
                        <strong>{loadResult.errorRate}% <span className="kpi-unit">({loadResult.failedRequests}/{loadResult.totalRequests})</span></strong>
                      </div>
                    </div>

                    {loadResult.histogram.length > 0 && (
                      <div className="seq-load-histogram">
                        {(() => {
                          const peak = Math.max(1, ...loadResult.histogram.map((b) => b.count))
                          return loadResult.histogram.map((bucket) => (
                            <div className="seq-hist-row" key={bucket.label}>
                              <span className="seq-hist-label">{bucket.label}</span>
                              <div className="seq-hist-track">
                                <div className="seq-hist-bar" style={{ width: `${Math.round((bucket.count / peak) * 100)}%` }} />
                              </div>
                              <span className="seq-hist-count">{bucket.count}</span>
                            </div>
                          ))
                        })()}
                      </div>
                    )}

                    {loadResult.steps.length > 0 && (
                      <div className="seq-load-table-wrap">
                        <table className="seq-load-table">
                          <thead>
                            <tr>
                              <th>Step</th>
                              <th>Reqs</th>
                              <th>Errors</th>
                              <th>Avg</th>
                              <th>p50</th>
                              <th>p95</th>
                              <th>p99</th>
                              <th>Max</th>
                            </tr>
                          </thead>
                          <tbody>
                            {loadResult.steps.map((st) => (
                              <tr key={st.stepId}>
                                <td>
                                  {st.method && <span className={`method-badge method-${st.method.toLowerCase()}`}>{st.method}</span>}{' '}
                                  {st.requestName}
                                </td>
                                <td>{st.count}</td>
                                <td className={st.failed > 0 ? 'check-failed' : ''}>{st.failed} ({st.errorRate}%)</td>
                                <td>{st.avgMs} ms</td>
                                <td>{st.p50Ms} ms</td>
                                <td>{st.p95Ms} ms</td>
                                <td>{st.p99Ms} ms</td>
                                <td>{st.maxMs} ms</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {loadResult.sampleErrors.length > 0 && (
                      <div className="seq-load-errors">
                        <strong>Sample errors</strong>
                        <ul>
                          {loadResult.sampleErrors.map((errMsg, idx) => (
                            <li key={idx}>{errMsg}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </section>
            )}

            {runError && (
              <div className="request-error seq-banner-error" role="alert">{runError}</div>
            )}

            <div
              className={`seq-workspace-body ${activeStep ? 'has-inspector' : ''} ${resizingInspector ? 'is-resizing' : ''}`}
              style={activeStep ? ({ '--seq-inspector-width': `${inspectorWidth}px` } as CSSProperties) : undefined}
            >
              <div className="seq-canvas" aria-label="Sequence workflow diagram">
                {requests.length === 0 ? (
                  <div className="empty-state">
                    <h2>Add saved requests first</h2>
                    <p>Sequence nodes reference saved requests from your Collections.</p>
                  </div>
                ) : (
                  <div className="seq-flow-track">
                    <div className={`seq-start-node ${running ? 'is-running' : ''}`}>
                      <svg className="seq-start-icon" width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                        <path d="M3 2.25L9.5 6L3 9.75V2.25Z" />
                      </svg>
                      <span>Start</span>
                    </div>

                    {selected.steps.map((step, index) => {
                      const request = requestById.get(step.requestId)
                      const state = stepState(step.id)
                      const isSelected = activeStepId === step.id
                      const promptCount = step.prompts?.length ?? 0
                      const filePromptCount = step.prompts?.filter((entry) => entry.inputType === 'file').length ?? 0
                      const textPromptCount = promptCount - filePromptCount
                      const extractCount = step.extractions.length
                      const assertCount = step.assertions.length

                      return (
                        <div className="seq-node-segment" key={step.id}>
                          <FlowConnector state={edgeState(step.id)} />
                          <button
                            type="button"
                            draggable={!running}
                            className={`seq-node is-${state.phase} ${step.disabled ? 'is-disabled' : ''} ${isSelected ? 'is-selected' : ''} ${dropStepId === step.id ? 'is-drop-target' : ''}`}
                            aria-pressed={isSelected}
                            onDragStart={(event) => {
                              setDragStepId(step.id)
                              event.dataTransfer.effectAllowed = 'move'
                              event.dataTransfer.setData('text/plain', step.id)
                            }}
                            onDragOver={(event) => {
                              if (!dragStepId || dragStepId === step.id) return
                              event.preventDefault()
                              event.dataTransfer.dropEffect = 'move'
                              setDropStepId(step.id)
                            }}
                            onDragLeave={() => {
                              setDropStepId((cur) => (cur === step.id ? null : cur))
                            }}
                            onDrop={(event) => {
                              event.preventDefault()
                              const sourceId = dragStepId || event.dataTransfer.getData('text/plain')
                              setDragStepId(null)
                              setDropStepId(null)
                              if (!sourceId || sourceId === step.id) return
                              editSequence((sequence) => {
                                const fromIdx = sequence.steps.findIndex((s) => s.id === sourceId)
                                const toIdx = sequence.steps.findIndex((s) => s.id === step.id)
                                if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return
                                const [moved] = sequence.steps.splice(fromIdx, 1)
                                sequence.steps.splice(toIdx, 0, moved)
                              })
                            }}
                            onDragEnd={() => {
                              setDragStepId(null)
                              setDropStepId(null)
                            }}
                            onClick={() => {
                              setActiveStepId(step.id)
                              if (state.phase === 'failed') setInspectorTab('result')
                            }}
                          >
                            <span className="seq-port seq-port-in" aria-hidden="true" />
                            <div className="seq-node-top">
                              <span className="seq-node-index">{String(index + 1).padStart(2, '0')}</span>
                              {request ? (
                                <span className={`method-badge method-${request.method.toLowerCase()}`}>{request.method}</span>
                              ) : (
                                <span className="method-badge method-delete">MISS</span>
                              )}
                              <span className="seq-node-status-slot">
                                <PhaseIcon state={state} />
                                {state.durationMs !== undefined && state.phase !== 'running' && state.phase !== 'waiting' && state.phase !== 'retrying' && state.phase !== 'polling' && state.phase !== 'prompting' && (
                                  <span className="seq-node-time">{state.durationMs.toFixed(0)} ms</span>
                                )}
                              </span>
                            </div>

                            <div className="seq-node-title">{request?.name ?? 'Missing request'}</div>
                            <div className="seq-node-url">{request?.url || 'Click to pick request'}</div>

                            <div className="seq-node-chips">
                              {step.disabled && <span className="seq-chip is-disabled-tag">disabled</span>}
                              {(step.delayMs ?? 0) > 0 && <span className="seq-chip is-info">wait {step.delayMs}ms</span>}
                              {step.poll?.enabled ? (
                                <span className="seq-chip is-info">poll ×{step.poll.maxAttempts}</span>
                              ) : (step.retryCount ?? 0) > 0 && (
                                <span className="seq-chip is-info">retry ×{step.retryCount}</span>
                              )}
                              {step.runIf?.variable.trim() && <span className="seq-chip is-info">if {step.runIf.variable.trim()}</span>}
                              {step.continueOnFailure && <span className="seq-chip is-warn">continue</span>}
                              {textPromptCount > 0 && <span className="seq-chip is-warn">{textPromptCount} prompt</span>}
                              {filePromptCount > 0 && <span className="seq-chip is-warn">{filePromptCount} file</span>}
                              {extractCount > 0 && <span className="seq-chip">{extractCount} var</span>}
                              {assertCount > 0 && <span className="seq-chip">{assertCount} check</span>}
                              {!step.disabled && promptCount === 0 && extractCount === 0 && assertCount === 0 && !(step.delayMs ?? 0) && !(step.retryCount ?? 0) && !step.poll?.enabled && !step.runIf?.variable.trim() && !step.continueOnFailure && (
                                <span className="seq-chip is-subtle">Click to edit</span>
                              )}
                            </div>

                            {(state.phase === 'running' || state.phase === 'waiting' || state.phase === 'retrying' || state.phase === 'polling') && (
                              <div className="seq-node-progress" aria-hidden="true" />
                            )}
                            <span className="seq-port seq-port-out" aria-hidden="true" />
                          </button>
                        </div>
                      )
                    })}

                    <div className="seq-node-segment">
                      <FlowConnector state="idle" />
                      <button
                        type="button"
                        className="seq-add-node"
                        onClick={addStep}
                      >
                        <span className="seq-add-plus" aria-hidden="true">+</span>
                        <span>Add step</span>
                      </button>
                    </div>
                  </div>
                )}

                {selected.steps.length > 0 && !activeStep && (
                  <p className="seq-canvas-hint">Click any step box above to configure its request, pop-up inputs, variable extractions, or assertions.</p>
                )}
              </div>

              {activeStep && (
                <aside className="seq-inspector" aria-label="Step detail inspector">
                  <div
                    className="pane-resizer pane-resizer-left"
                    role="separator"
                    aria-orientation="vertical"
                    aria-label="Resize step inspector drawer"
                    title="Drag to resize · Double-click to reset"
                    onDoubleClick={() => setInspectorWidth(DEFAULT_INSPECTOR_WIDTH)}
                    onPointerDown={(event) => {
                      event.preventDefault()
                      const startX = event.clientX
                      const startWidth = inspectorWidth
                      setResizingInspector(true)
                      const target = event.currentTarget
                      target.setPointerCapture(event.pointerId)
                      const onMove = (moveEvent: PointerEvent) => {
                        const delta = startX - moveEvent.clientX
                        const next = Math.max(MIN_INSPECTOR_WIDTH, Math.min(MAX_INSPECTOR_WIDTH, Math.round(startWidth + delta)))
                        setInspectorWidth(next)
                      }
                      const onUp = () => {
                        setResizingInspector(false)
                        target.removeEventListener('pointermove', onMove)
                        target.removeEventListener('pointerup', onUp)
                        target.removeEventListener('pointercancel', onUp)
                      }
                      target.addEventListener('pointermove', onMove)
                      target.addEventListener('pointerup', onUp)
                      target.addEventListener('pointercancel', onUp)
                    }}
                  />
                  <div className="seq-inspector-head">
                    <div className="seq-inspector-title">
                      <span className="seq-node-index">{String(activeStepIndex + 1).padStart(2, '0')}</span>
                      <strong title={requestById.get(activeStep.requestId)?.name ?? 'Step details'}>
                        {requestById.get(activeStep.requestId)?.name ?? 'Step details'}
                      </strong>
                    </div>
                    <div className="seq-inspector-actions">
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="Move step earlier"
                        title="Move step earlier"
                        disabled={activeStepIndex <= 0}
                        onClick={() => editSequence((sequence) => {
                          const [item] = sequence.steps.splice(activeStepIndex, 1)
                          sequence.steps.splice(activeStepIndex - 1, 0, item)
                        })}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M10 3.5L5.5 8L10 12.5" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="Move step later"
                        title="Move step later"
                        disabled={activeStepIndex >= selected.steps.length - 1}
                        onClick={() => editSequence((sequence) => {
                          const [item] = sequence.steps.splice(activeStepIndex, 1)
                          sequence.steps.splice(activeStepIndex + 1, 0, item)
                        })}
                      >
                        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M6 3.5L10.5 8L6 12.5" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="Duplicate step"
                        title="Duplicate step"
                        onClick={() => duplicateStep(activeStepIndex)}
                      >
                        <DuplicateIcon />
                      </button>
                      <button
                        type="button"
                        className="icon-button icon-button-danger"
                        aria-label="Remove step"
                        title="Delete step"
                        onClick={() => {
                          editSequence((sequence) => { sequence.steps.splice(activeStepIndex, 1) })
                          setActiveStepId(null)
                        }}
                      >
                        <TrashIcon />
                      </button>
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        onClick={() => setActiveStepId(null)}
                      >
                        Close
                      </button>
                    </div>
                  </div>

                  <div className="seq-inspector-runbar">
                    <label className="seq-step-enable-toggle" title="Toggle whether this step runs during sequence execution">
                      <input
                        type="checkbox"
                        checked={!activeStep.disabled}
                        onChange={(event) => {
                          const enabled = event.target.checked
                          editStep(activeStep.id, (draft) => {
                            if (enabled) delete draft.disabled
                            else draft.disabled = true
                          })
                        }}
                      />
                      <span>{activeStep.disabled ? 'Disabled' : 'Enabled'}</span>
                    </label>
                    <div className="seq-inspector-runbar-actions">
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        disabled={running || Boolean(activeStep.disabled)}
                        title="Run only this step (reusing extracted variables from previous steps if available)"
                        onClick={() => {
                          void runSequence(false, {
                            startStepIndex: activeStepIndex,
                            endStepIndex: activeStepIndex
                          })
                        }}
                      >
                        ▶ Run step
                      </button>
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        disabled={running}
                        title="Run from this step to the end of the sequence"
                        onClick={() => {
                          void runSequence(false, {
                            startStepIndex: activeStepIndex
                          })
                        }}
                      >
                        ▶▶ From here
                      </button>
                    </div>
                  </div>

                  <div className="request-tabs" role="tablist" aria-label="Step configuration tabs">
                    {([
                      ['general', 'Request & Input', activeStep.prompts?.length ?? 0],
                      ['extract', 'Extract', activeStep.extractions.length],
                      ['assert', 'Assertions', activeStep.assertions.length],
                      ...(activeStepReport ? ([['result', 'Result', 0]] as const) : [])
                    ] as const).map(([id, label, count]) => (
                      <button
                        type="button"
                        role="tab"
                        key={id}
                        aria-selected={inspectorTab === id}
                        className={inspectorTab === id ? 'active' : ''}
                        onClick={() => setInspectorTab(id)}
                      >
                        {label}
                        {count > 0 && <span className="tab-count">{count}</span>}
                      </button>
                    ))}
                  </div>

                  <div className="seq-inspector-body">
                    {inspectorTab === 'general' && (
                      <div className="seq-inspector-section">
                        <div className="field">
                          <div className="seq-target-head">
                            <label htmlFor="seq-target-request">Target request</label>
                            {activeRequestEntry && (
                              <span
                                className="seq-collection-badge"
                                title={`Collection: ${formatRequestLocation(activeRequestEntry)}`}
                              >
                                {formatRequestLocation(activeRequestEntry)}
                              </span>
                            )}
                          </div>
                          <TargetRequestPicker
                            value={activeStep.requestId}
                            entries={requestEntries}
                            selectedEntry={activeRequestEntry}
                            onChange={(nextRequestId) => editStep(activeStep.id, (draft) => { draft.requestId = nextRequestId })}
                          />
                        </div>

                        {requestById.get(activeStep.requestId) && (
                          <StepRequestBodyPreview
                            request={requestById.get(activeStep.requestId)!}
                            environment={activeEnvironment}
                            onOpenRequest={onOpenRequest}
                          />
                        )}

                        <div className="sequence-subsection">
                          <div className="sequence-subsection-heading">
                            <div>
                              <strong>Flow control</strong>
                              <small>Delay before execution, retry on failure, or continue if this step fails.</small>
                            </div>
                          </div>
                          <div className="seq-flow-controls-grid">
                            <label className="field">
                              <span>Delay before step (ms)</span>
                              <input
                                type="number"
                                min={0}
                                max={300000}
                                step={250}
                                value={activeStep.delayMs ?? 0}
                                onChange={(event) => {
                                  const val = event.target.valueAsNumber
                                  if (Number.isNaN(val)) return
                                  editStep(activeStep.id, (draft) => {
                                    draft.delayMs = Math.max(0, Math.min(300000, Math.round(val)))
                                  })
                                }}
                              />
                            </label>
                            <label className="field">
                              <span>Retry on failure</span>
                              <input
                                type="number"
                                min={0}
                                max={10}
                                value={activeStep.retryCount ?? 0}
                                onChange={(event) => {
                                  const val = event.target.valueAsNumber
                                  if (Number.isNaN(val)) return
                                  editStep(activeStep.id, (draft) => {
                                    draft.retryCount = Math.max(0, Math.min(10, Math.round(val)))
                                  })
                                }}
                              />
                            </label>
                            <label className="field">
                              <span>Retry delay (ms)</span>
                              <input
                                type="number"
                                min={0}
                                max={60000}
                                step={250}
                                value={activeStep.retryDelayMs ?? 500}
                                onChange={(event) => {
                                  const val = event.target.valueAsNumber
                                  if (Number.isNaN(val)) return
                                  editStep(activeStep.id, (draft) => {
                                    draft.retryDelayMs = Math.max(0, Math.min(60000, Math.round(val)))
                                  })
                                }}
                              />
                            </label>
                          </div>
                          <label className="extract-secret seq-continue-toggle">
                            <input
                              type="checkbox"
                              checked={Boolean(activeStep.continueOnFailure)}
                              onChange={(event) => {
                                const checked = event.target.checked
                                editStep(activeStep.id, (draft) => {
                                  draft.continueOnFailure = checked
                                })
                              }}
                            />
                            <span>Continue sequence if this step fails</span>
                          </label>

                          <div className="seq-compact-card">
                            <label className="extract-secret">
                              <input
                                type="checkbox"
                                checked={Boolean(activeStep.poll?.enabled)}
                                onChange={(event) => {
                                  const enabled = event.target.checked
                                  editStep(activeStep.id, (draft) => {
                                    if (enabled) {
                                      draft.poll = {
                                        enabled: true,
                                        intervalMs: draft.poll?.intervalMs ?? 2000,
                                        maxAttempts: draft.poll?.maxAttempts ?? 10,
                                        ...(draft.poll?.timeoutMs ? { timeoutMs: draft.poll.timeoutMs } : {})
                                      }
                                    } else {
                                      delete draft.poll
                                    }
                                  })
                                }}
                              />
                              <span>Poll until assertions pass</span>
                            </label>
                            {activeStep.poll?.enabled && (
                              <>
                                <div className="seq-flow-controls-grid">
                                  <label className="field">
                                    <span>Interval (ms)</span>
                                    <input
                                      aria-label="Poll interval in milliseconds"
                                      type="number"
                                      min={100}
                                      max={60000}
                                      step={250}
                                      value={activeStep.poll.intervalMs}
                                      onChange={(event) => {
                                        const val = event.target.valueAsNumber
                                        if (Number.isNaN(val)) return
                                        editStep(activeStep.id, (draft) => {
                                          if (draft.poll) draft.poll.intervalMs = Math.max(100, Math.min(60000, Math.round(val)))
                                        })
                                      }}
                                    />
                                  </label>
                                  <label className="field">
                                    <span>Max attempts</span>
                                    <input
                                      aria-label="Poll max attempts"
                                      type="number"
                                      min={2}
                                      max={100}
                                      value={activeStep.poll.maxAttempts}
                                      onChange={(event) => {
                                        const val = event.target.valueAsNumber
                                        if (Number.isNaN(val)) return
                                        editStep(activeStep.id, (draft) => {
                                          if (draft.poll) draft.poll.maxAttempts = Math.max(2, Math.min(100, Math.round(val)))
                                        })
                                      }}
                                    />
                                  </label>
                                  <label className="field">
                                    <span>Timeout (ms, opt.)</span>
                                    <input
                                      aria-label="Poll timeout in milliseconds"
                                      type="number"
                                      min={500}
                                      max={600000}
                                      step={1000}
                                      placeholder="None"
                                      value={activeStep.poll.timeoutMs ?? ''}
                                      onChange={(event) => {
                                        const raw = event.target.value.trim()
                                        editStep(activeStep.id, (draft) => {
                                          if (!draft.poll) return
                                          if (!raw) {
                                            delete draft.poll.timeoutMs
                                          } else {
                                            const val = Number(raw)
                                            if (!Number.isNaN(val)) {
                                              draft.poll.timeoutMs = Math.max(500, Math.min(600000, Math.round(val)))
                                            }
                                          }
                                        })
                                      }}
                                    />
                                  </label>
                                </div>
                                <small className="field-hint">
                                  Repeats this step until all assertions pass (e.g. JSON status equals &ldquo;COMPLETED&rdquo;).
                                </small>
                              </>
                            )}
                          </div>

                          <div className="seq-compact-card">
                            <label className="extract-secret">
                              <input
                                type="checkbox"
                                checked={Boolean(activeStep.runIf)}
                                onChange={(event) => {
                                  const enabled = event.target.checked
                                  editStep(activeStep.id, (draft) => {
                                    if (enabled) {
                                      draft.runIf = { variable: 'requireOtp', operator: 'equals', expected: 'true' }
                                    } else {
                                      delete draft.runIf
                                    }
                                  })
                                }}
                              />
                              <span>Conditional execution (Run if)</span>
                            </label>
                            {activeStep.runIf && (
                              <>
                                <div className="seq-compact-grid">
                                  <input
                                    aria-label="Condition variable name"
                                    placeholder="variable (e.g. requireOtp)"
                                    value={activeStep.runIf.variable}
                                    onChange={(event) => {
                                      const variable = event.target.value
                                      editStep(activeStep.id, (draft) => {
                                        if (draft.runIf) draft.runIf.variable = variable
                                      })
                                    }}
                                  />
                                  <select
                                    aria-label="Condition operator"
                                    value={activeStep.runIf.operator}
                                    onChange={(event) => {
                                      const operator = event.target.value as StepConditionOperator
                                      editStep(activeStep.id, (draft) => {
                                        if (draft.runIf) draft.runIf.operator = operator
                                      })
                                    }}
                                  >
                                    <option value="equals">equals</option>
                                    <option value="notEquals">not equals</option>
                                    <option value="contains">contains</option>
                                    <option value="exists">exists (non-empty)</option>
                                    <option value="notExists">not exists (empty)</option>
                                  </select>
                                  {activeStep.runIf.operator !== 'exists' && activeStep.runIf.operator !== 'notExists' && (
                                    <input
                                      aria-label="Condition expected value"
                                      placeholder="Expected value (e.g. true)"
                                      value={activeStep.runIf.expected ?? ''}
                                      onChange={(event) => {
                                        const expected = event.target.value
                                        editStep(activeStep.id, (draft) => {
                                          if (draft.runIf) draft.runIf.expected = expected
                                        })
                                      }}
                                    />
                                  )}
                                </div>
                                <small className="field-hint">
                                  Skips this step (and continues the flow) when the condition is not met.
                                </small>
                              </>
                            )}
                          </div>
                        </div>

                        <div className="sequence-subsection">
                          <div className="sequence-subsection-heading">
                            <div>
                              <strong>Pop-up inputs</strong>
                              <small>Pause before this step for OTP, file upload (binary or Base64), or manual values.</small>
                            </div>
                            <div className="button-row">
                              <button
                                type="button"
                                className="button button-small button-secondary"
                                onClick={() => editStep(activeStep.id, (draft) => {
                                  draft.prompts = [...(draft.prompts ?? []), newOtpPrompt()]
                                })}
                              >
                                + OTP
                              </button>
                              <button
                                type="button"
                                className="button button-small button-secondary"
                                onClick={() => editStep(activeStep.id, (draft) => {
                                  draft.prompts = [...(draft.prompts ?? []), newFilePrompt()]
                                })}
                              >
                                + File
                              </button>
                              <button
                                type="button"
                                className="button button-small button-secondary"
                                onClick={() => editStep(activeStep.id, (draft) => {
                                  draft.prompts = [...(draft.prompts ?? []), newManualPrompt()]
                                })}
                              >
                                + Input
                              </button>
                            </div>
                          </div>

                          {(activeStep.prompts?.length ?? 0) === 0 ? (
                            <div className="empty-rows">No pop-up inputs. Runs automatically.</div>
                          ) : (activeStep.prompts ?? []).map((prompt) => {
                            const isFilePrompt = prompt.inputType === 'file'
                            return (
                              <div className="seq-compact-card" key={prompt.id}>
                                <div className="seq-compact-grid">
                                  <div className="seq-prompt-type-row">
                                    <select
                                      aria-label="Prompt input type"
                                      value={isFilePrompt ? 'file' : 'text'}
                                      onChange={(event) => {
                                        const nextType = event.target.value === 'file' ? 'file' : 'text'
                                        editStep(activeStep.id, (draft) => {
                                          const item = draft.prompts?.find((entry) => entry.id === prompt.id)
                                          if (!item) return
                                          item.inputType = nextType
                                          if (nextType === 'file' && !item.fileMode) {
                                            item.fileMode = 'base64'
                                          }
                                        })
                                      }}
                                    >
                                      <option value="text">Text / OTP</option>
                                      <option value="file">File upload</option>
                                    </select>
                                    <input
                                      aria-label="Prompt label"
                                      placeholder={isFilePrompt ? 'Pilih File Dokumen' : 'Tolong Masukan OTP'}
                                      value={prompt.label}
                                      onChange={(event) => {
                                        const label = event.target.value
                                        editStep(activeStep.id, (draft) => {
                                          const item = draft.prompts?.find((entry) => entry.id === prompt.id)
                                          if (item) item.label = label
                                        })
                                      }}
                                    />
                                  </div>
                                  <input
                                    aria-label="Prompt variable"
                                    placeholder={isFilePrompt ? 'variable (documentFile)' : 'variable (otp)'}
                                    value={prompt.variable}
                                    onChange={(event) => {
                                      const variable = event.target.value
                                      editStep(activeStep.id, (draft) => {
                                        const item = draft.prompts?.find((entry) => entry.id === prompt.id)
                                        if (item) item.variable = variable
                                      })
                                    }}
                                  />
                                  <input
                                    aria-label="Prompt body field"
                                    placeholder={isFilePrompt ? 'body field (file / data.document)' : 'body field (otp)'}
                                    value={prompt.bodyField ?? ''}
                                    onChange={(event) => {
                                      const bodyField = event.target.value
                                      editStep(activeStep.id, (draft) => {
                                        const item = draft.prompts?.find((entry) => entry.id === prompt.id)
                                        if (item) item.bodyField = bodyField
                                      })
                                    }}
                                  />
                                  {isFilePrompt && (
                                    <>
                                      <select
                                        aria-label="File conversion mode"
                                        value={prompt.fileMode ?? 'base64'}
                                        onChange={(event) => {
                                          const fileMode = event.target.value as FileEncodingMode
                                          editStep(activeStep.id, (draft) => {
                                            const item = draft.prompts?.find((entry) => entry.id === prompt.id)
                                            if (item) item.fileMode = fileMode
                                          })
                                        }}
                                      >
                                        <option value="base64">Convert to Base64 (raw)</option>
                                        <option value="dataUrl">Convert to Base64 (Data URL)</option>
                                        <option value="file">Multipart file upload (binary)</option>
                                      </select>
                                      <input
                                        aria-label="Accepted file extensions"
                                        placeholder="Filter extensions (optional, e.g. .pdf,.png,.jpg)"
                                        value={prompt.accept ?? ''}
                                        onChange={(event) => {
                                          const accept = event.target.value
                                          editStep(activeStep.id, (draft) => {
                                            const item = draft.prompts?.find((entry) => entry.id === prompt.id)
                                            if (item) item.accept = accept
                                          })
                                        }}
                                      />
                                      {prompt.variable.trim() && (
                                        <small className="field-hint">
                                          Exposes <code>{`{{${prompt.variable.trim()}}}`}</code>, <code>{`{{${prompt.variable.trim()}_name}}`}</code>, <code>{`{{${prompt.variable.trim()}_mime}}`}</code>
                                        </small>
                                      )}
                                    </>
                                  )}
                                </div>
                                <div className="seq-compact-footer">
                                  {!isFilePrompt ? (
                                    <label className="extract-secret">
                                      <input
                                        type="checkbox"
                                        checked={Boolean(prompt.secret)}
                                        onChange={(event) => {
                                          const secret = event.target.checked
                                          editStep(activeStep.id, (draft) => {
                                            const item = draft.prompts?.find((entry) => entry.id === prompt.id)
                                            if (item) item.secret = secret
                                          })
                                        }}
                                      />
                                      <span>Secret</span>
                                    </label>
                                  ) : (
                                    <span className="seq-prompt-mode-note">
                                      {prompt.fileMode === 'file' ? 'Sends binary file' : prompt.fileMode === 'dataUrl' ? 'Sends Data URL' : 'Sends Base64'}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    className="icon-button icon-button-danger"
                                    aria-label="Remove pop-up input"
                                    title="Delete pop-up input"
                                    onClick={() => editStep(activeStep.id, (draft) => {
                                      draft.prompts = (draft.prompts ?? []).filter((entry) => entry.id !== prompt.id)
                                    })}
                                  >
                                    <TrashIcon />
                                  </button>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      </div>
                    )}

                    {inspectorTab === 'extract' && (
                      <div className="seq-inspector-section">
                        <div className="sequence-subsection-heading">
                          <div>
                            <strong>Extract variables</strong>
                            <small>Pass response values to later steps as {'{{variable}}'}.</small>
                          </div>
                          <button
                            type="button"
                            className="button button-small button-secondary"
                            onClick={() => editStep(activeStep.id, (draft) => {
                              draft.extractions.push({ id: createId(), variable: 'value', source: 'json', path: 'data.id' })
                            })}
                          >
                            + Add
                          </button>
                        </div>

                        {activeStep.extractions.length === 0 ? (
                          <div className="empty-rows">No variables extracted on this step.</div>
                        ) : activeStep.extractions.map((extraction) => (
                          <div className="seq-compact-card" key={extraction.id}>
                            <div className="seq-compact-grid">
                              <input
                                aria-label="Variable name"
                                placeholder="variable"
                                value={extraction.variable}
                                onChange={(event) => {
                                  const variable = event.target.value
                                  editStep(activeStep.id, (draft) => {
                                    const item = draft.extractions.find((entry) => entry.id === extraction.id)
                                    if (item) item.variable = variable
                                  })
                                }}
                              />
                              <select
                                aria-label="Extraction source"
                                value={extraction.source}
                                onChange={(event) => {
                                  const source = event.target.value
                                  if (source !== 'header' && source !== 'json') return
                                  editStep(activeStep.id, (draft) => {
                                    const item = draft.extractions.find((entry) => entry.id === extraction.id)
                                    if (item) {
                                      item.source = source
                                      item.path = source === 'header' ? 'content-type' : 'data.id'
                                    }
                                  })
                                }}
                              >
                                <option value="json">JSON field</option>
                                <option value="header">Header</option>
                              </select>
                              <input
                                aria-label="Extraction path"
                                placeholder={extraction.source === 'header' ? 'x-request-id' : 'data.orderId'}
                                value={extraction.path}
                                onChange={(event) => {
                                  const path = event.target.value
                                  editStep(activeStep.id, (draft) => {
                                    const item = draft.extractions.find((entry) => entry.id === extraction.id)
                                    if (item) item.path = path
                                  })
                                }}
                              />
                            </div>
                            <div className="seq-compact-footer">
                              <label className="extract-secret">
                                <input
                                  type="checkbox"
                                  checked={Boolean(extraction.secret)}
                                  onChange={(event) => {
                                    const secret = event.target.checked
                                    editStep(activeStep.id, (draft) => {
                                      const item = draft.extractions.find((entry) => entry.id === extraction.id)
                                      if (item) item.secret = secret
                                    })
                                  }}
                                />
                                <span>Secret</span>
                              </label>
                              <button
                                type="button"
                                className="icon-button icon-button-danger"
                                aria-label="Remove extraction"
                                title="Delete extraction"
                                onClick={() => editStep(activeStep.id, (draft) => {
                                  draft.extractions = draft.extractions.filter((entry) => entry.id !== extraction.id)
                                })}
                              >
                                <TrashIcon />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {inspectorTab === 'assert' && (
                      <div className="seq-inspector-section">
                        <div className="sequence-subsection-heading">
                          <div>
                            <strong>Assertions</strong>
                            <small>Verify status, headers, or JSON values before continuing.</small>
                          </div>
                          <button
                            type="button"
                            className="button button-small button-secondary"
                            onClick={() => editStep(activeStep.id, (draft) => { draft.assertions.push(newAssertion('status')) })}
                          >
                            + Add
                          </button>
                        </div>

                        {activeStep.assertions.length === 0 ? (
                          <div className="empty-rows">No assertions. Request errors still stop the flow.</div>
                        ) : activeStep.assertions.map((assertion) => (
                          <div className="seq-compact-card" key={assertion.id}>
                            <div className="seq-compact-grid">
                              <select
                                aria-label="Assertion source"
                                value={assertion.source}
                                onChange={(event) => {
                                  const source = event.target.value
                                  if (
                                    source !== 'status' &&
                                    source !== 'responseTime' &&
                                    source !== 'header' &&
                                    source !== 'body' &&
                                    source !== 'json'
                                  ) return
                                  editAssertion(activeStep.id, assertion.id, (current) => newAssertion(source, current.id))
                                }}
                              >
                                <option value="status">Status</option>
                                <option value="responseTime">Response time (&lt; ms)</option>
                                <option value="header">Header</option>
                                <option value="body">Response body</option>
                                <option value="json">JSON field</option>
                              </select>
                              {(assertion.source === 'header' || assertion.source === 'json') && (
                                <input
                                  aria-label="Assertion path"
                                  placeholder={assertion.source === 'header' ? 'content-type' : 'data.id'}
                                  value={assertion.path}
                                  onChange={(event) => {
                                    const path = event.target.value
                                    editAssertion(activeStep.id, assertion.id, (current) =>
                                      current.source === 'header' || current.source === 'json'
                                        ? { ...current, path }
                                        : current
                                    )
                                  }}
                                />
                              )}
                              {assertion.source === 'json' && (
                                <select
                                  aria-label="JSON assertion operator"
                                  value={assertion.operator}
                                  onChange={(event) => {
                                    const operator = event.target.value
                                    editAssertion(activeStep.id, assertion.id, (current) => {
                                      if (current.source !== 'json') return current
                                      if (operator === 'exists') return { id: current.id, source: 'json', path: current.path, operator: 'exists' }
                                      if (operator === 'matches') {
                                        const prev = current.operator === 'exists'
                                          ? ''
                                          : typeof current.expected === 'string'
                                            ? current.expected
                                            : JSON.stringify(current.expected)
                                        return { id: current.id, source: 'json', path: current.path, operator: 'matches', expected: prev }
                                      }
                                      if (operator === 'equals' || operator === 'contains') {
                                        return { id: current.id, source: 'json', path: current.path, operator, expected: current.operator === 'exists' ? '' : current.expected }
                                      }
                                      return current
                                    })
                                  }}
                                >
                                  <option value="exists">exists</option>
                                  <option value="equals">equals</option>
                                  <option value="contains">contains</option>
                                  <option value="matches">matches regex</option>
                                </select>
                              )}
                              {assertion.source === 'header' && (
                                <select
                                  aria-label="Header assertion operator"
                                  value={assertion.operator}
                                  onChange={(event) => {
                                    const operator = event.target.value
                                    if (operator !== 'equals' && operator !== 'contains' && operator !== 'matches') return
                                    editAssertion(activeStep.id, assertion.id, (current) => current.source === 'header' ? { ...current, operator } : current)
                                  }}
                                >
                                  <option value="equals">equals</option>
                                  <option value="contains">contains</option>
                                  <option value="matches">matches regex</option>
                                </select>
                              )}
                              {assertion.source === 'body' && (
                                <select
                                  aria-label="Body assertion operator"
                                  value={assertion.operator}
                                  onChange={(event) => {
                                    const operator = event.target.value
                                    if (operator !== 'contains' && operator !== 'matches') return
                                    editAssertion(activeStep.id, assertion.id, (current) => current.source === 'body' ? { ...current, operator } : current)
                                  }}
                                >
                                  <option value="contains">contains</option>
                                  <option value="matches">matches regex</option>
                                </select>
                              )}
                              {assertion.source === 'status' ? (
                                <input
                                  aria-label="Expected status"
                                  type="number"
                                  min={100}
                                  max={599}
                                  value={assertion.expected}
                                  onChange={(event) => {
                                    const expected = event.target.valueAsNumber
                                    if (Number.isNaN(expected)) return
                                    editAssertion(activeStep.id, assertion.id, (current) => current.source === 'status' ? { ...current, expected } : current)
                                  }}
                                />
                              ) : assertion.source === 'responseTime' ? (
                                <input
                                  aria-label="Maximum response time in milliseconds"
                                  type="number"
                                  min={1}
                                  max={300000}
                                  step={50}
                                  value={assertion.expected}
                                  onChange={(event) => {
                                    const expected = event.target.valueAsNumber
                                    if (Number.isNaN(expected)) return
                                    editAssertion(activeStep.id, assertion.id, (current) => current.source === 'responseTime' ? { ...current, expected } : current)
                                  }}
                                />
                              ) : assertion.source === 'json' && assertion.operator === 'exists' ? (
                                <span className="assertion-operator">value present</span>
                              ) : (
                                <input
                                  aria-label="Expected assertion value"
                                  placeholder={
                                    assertion.operator === 'matches'
                                      ? 'Regex pattern (e.g. ^ord_[0-9]+$)'
                                      : assertion.source === 'json'
                                        ? 'JSON value'
                                        : 'Expected text'
                                  }
                                  value={
                                    assertion.source === 'json' && assertion.operator !== 'matches'
                                      ? JSON.stringify(assertion.expected)
                                      : assertion.expected
                                  }
                                  onChange={(event) => {
                                    const value = event.target.value
                                    editAssertion(activeStep.id, assertion.id, (current) => {
                                      if (current.source === 'header' || current.source === 'body') return { ...current, expected: value }
                                      if (current.source === 'json' && current.operator === 'matches') return { ...current, expected: value }
                                      if (current.source === 'json' && current.operator !== 'exists') return { ...current, expected: parseJsonInput(value) as typeof current.expected }
                                      return current
                                    })
                                  }}
                                />
                              )}
                            </div>
                            <div className="seq-compact-footer">
                              <span />
                              <button
                                type="button"
                                className="icon-button icon-button-danger"
                                aria-label="Remove assertion"
                                title="Delete assertion"
                                onClick={() => editStep(activeStep.id, (draft) => {
                                  draft.assertions = draft.assertions.filter((entry) => entry.id !== assertion.id)
                                })}
                              >
                                <TrashIcon />
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {inspectorTab === 'result' && activeStepReport && (
                      <div className="seq-inspector-section">
                        <div className="seq-result-summary-row">
                          <span className={`run-status run-${activeStepReport.status}`}>{activeStepReport.status}</span>
                          {activeStepReport.response?.status !== undefined && (
                            <span>HTTP {activeStepReport.response.status}</span>
                          )}
                          <span>{(activeStepReport.durationMs ?? 0).toFixed(0)} ms</span>
                        </div>
                        {activeStepReport.error && (
                          <div className="request-error" role="alert">{activeStepReport.error}</div>
                        )}
                        {(activeStepReport.assertions ?? []).length > 0 && (
                          <div className="report-result-section">
                            <strong>Assertions</strong>
                            {(activeStepReport.assertions ?? []).map((a) => (
                              <div className="report-check-row" key={a.assertionId}>
                                <span className={a.passed ? 'check-passed' : 'check-failed'}>{a.passed ? 'PASS' : 'FAIL'}</span>
                                <span>{a.message}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {(activeStepReport.extractions ?? []).length > 0 && (
                          <div className="report-result-section">
                            <strong>Extracted variables</strong>
                            {(activeStepReport.extractions ?? []).map((e) => (
                              <div className="report-check-row" key={e.extractionId}>
                                <span className={e.success ? 'check-passed' : 'check-failed'}>{e.success ? 'SET' : 'MISS'}</span>
                                <code>{`{{${e.variable}}}`}</code>
                                <span>{e.redacted ? '••••••••' : JSON.stringify(e.value) ?? '—'}</span>
                              </div>
                            ))}
                          </div>
                        )}
                        {(activeStepReport.variables ?? []).length > 0 && (() => {
                          const allVars = activeStepReport.variables ?? []
                          const term = varFilter.trim().toLowerCase()
                          const visibleVars = term
                            ? allVars.filter(
                                (v) =>
                                  v.key.toLowerCase().includes(term) ||
                                  v.source.toLowerCase().includes(term) ||
                                  (!v.redacted && (v.value ?? '').toLowerCase().includes(term))
                              )
                            : allVars
                          return (
                            <div className="report-result-section runtime-vars-section">
                              <div className="runtime-vars-head">
                                <strong>Runtime variables ({allVars.length})</strong>
                                {allVars.length > 4 && (
                                  <input
                                    className="runtime-vars-filter"
                                    aria-label="Filter runtime variables"
                                    placeholder="Filter vars…"
                                    value={varFilter}
                                    onChange={(event) => setVarFilter(event.target.value)}
                                  />
                                )}
                              </div>
                              <div className="runtime-vars-list">
                                {visibleVars.length === 0 ? (
                                  <div className="empty-rows">No variables match &ldquo;{varFilter}&rdquo;.</div>
                                ) : visibleVars.map((v) => (
                                  <div className="runtime-var-row" key={v.key}>
                                    <span className={`var-source-pill is-${v.source}`}>{v.source}</span>
                                    <code className="runtime-var-key">{`{{${v.key}}}`}</code>
                                    <span
                                      className={`runtime-var-val ${v.redacted ? 'is-redacted' : ''}`}
                                      title={v.redacted ? 'Redacted secret' : v.value ?? ''}
                                    >
                                      {v.redacted ? '••••••••' : (v.value || '—')}
                                    </span>
                                    {!v.redacted && v.value && (
                                      <button
                                        type="button"
                                        className="runtime-var-copy"
                                        title={`Copy value of {{${v.key}}}`}
                                        onClick={() => {
                                          if (typeof navigator === 'undefined' || !navigator.clipboard) return
                                          void navigator.clipboard.writeText(v.value ?? '').then(() => {
                                            setCopiedVarKey(v.key)
                                            window.setTimeout(() => setCopiedVarKey((cur) => (cur === v.key ? null : cur)), 1200)
                                          })
                                        }}
                                      >
                                        {copiedVarKey === v.key ? 'Copied' : 'Copy'}
                                      </button>
                                    )}
                                  </div>
                                ))}
                              </div>
                            </div>
                          )
                        })()}
                      </div>
                    )}
                  </div>
                </aside>
              )}
            </div>
          </div>
        )}
      </section>

      {completionModalReport && (
        <SequenceResultModal
          report={completionModalReport}
          isActive={isActive}
          onClose={() => setCompletionModalReport(null)}
          onRunAgain={() => { void runSequence(Boolean(completionModalReport.iterations && batchReady)) }}
          onViewReports={onOpenReports}
        />
      )}

      <ConfirmDeleteModal
        target={pendingDelete}
        onCancel={() => setPendingDelete(null)}
        onConfirm={confirmDeleteSequence}
      />
    </div>
  )
}
