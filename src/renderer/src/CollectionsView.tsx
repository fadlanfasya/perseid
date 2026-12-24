import { useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react'
import { createPortal } from 'react-dom'
import { importCollectionContent, type ImportCollectionResult } from '../../shared/collection-import'
import { parseCurlCommand } from '../../shared/curl'
import type { AuthConfig, Collection, CollectionFolder, Environment, KeyValue, RequestDefinition } from '../../shared/domain'
import type { ExecuteRequestResult } from '../../shared/ipc'
import { ConfirmDeleteModal, type DeleteConfirmationTarget } from './ConfirmDeleteModal'
import { createDefaultOAuth2Auth, OAuth2AuthEditor } from './OAuth2AuthEditor'
import { RequestEditor } from './RequestEditor'
import { VariableInput, type UpdateVariableFn } from './VariablePopover'
import {
  cloneCollection,
  cloneFolder,
  cloneRequest,
  createCollection,
  createFolder,
  createId,
  createRequest,
  findContainer,
  findFolder,
  findRequest,
  findRequestParentId,
  insertCollectionCopy,
  insertFolderCopy,
  insertRequestCopy,
  moveRequest,
  removeFolder,
  removeRequest
} from './workspace-utils'

type Selection = { type: 'collection' | 'folder' | 'request'; id: string }

const COLLECTIONS_UI_STORAGE_KEY = 'perseid-collections-ui-state'
const COLLECTIONS_SIDEBAR_WIDTH_KEY = 'perseid-collections-sidebar-width'
const DEFAULT_SIDEBAR_WIDTH = 268
const MIN_SIDEBAR_WIDTH = 200
const MAX_SIDEBAR_WIDTH = 460

function loadSidebarWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_SIDEBAR_WIDTH
  try {
    const raw = Number(window.localStorage.getItem(COLLECTIONS_SIDEBAR_WIDTH_KEY))
    if (Number.isFinite(raw) && raw >= MIN_SIDEBAR_WIDTH && raw <= MAX_SIDEBAR_WIDTH) return raw
  } catch {
    // Ignore storage read errors
  }
  return DEFAULT_SIDEBAR_WIDTH
}

interface PersistedCollectionsUiState {
  selection: Selection | null
  openRequestIds: string[]
  collapsedIds: Record<string, boolean>
}

function loadCollectionsUiState(collections: Collection[]): PersistedCollectionsUiState {
  const empty: PersistedCollectionsUiState = { selection: null, openRequestIds: [], collapsedIds: {} }
  if (typeof window === 'undefined') return empty
  try {
    const raw = window.localStorage.getItem(COLLECTIONS_UI_STORAGE_KEY)
    if (!raw) return empty
    const parsed = JSON.parse(raw) as Partial<PersistedCollectionsUiState>
    const openRequestIds = Array.isArray(parsed.openRequestIds)
      ? parsed.openRequestIds.filter((id): id is string => typeof id === 'string' && Boolean(findRequest(collections, id)))
      : []
    const collapsedIds: Record<string, boolean> =
      parsed.collapsedIds && typeof parsed.collapsedIds === 'object'
        ? Object.fromEntries(
            Object.entries(parsed.collapsedIds).filter(([, value]) => value === true)
          )
        : {}

    let selection: Selection | null = null
    if (parsed.selection && typeof parsed.selection === 'object' && typeof parsed.selection.id === 'string') {
      const candidate = parsed.selection
      if (candidate.type === 'collection' && collections.some((c) => c.id === candidate.id)) {
        selection = { type: 'collection', id: candidate.id }
      } else if (candidate.type === 'folder' && findFolder(collections, candidate.id)) {
        selection = { type: 'folder', id: candidate.id }
      } else if (candidate.type === 'request' && findRequest(collections, candidate.id)) {
        selection = { type: 'request', id: candidate.id }
        if (!openRequestIds.includes(candidate.id)) openRequestIds.push(candidate.id)
      }
    }

    return { selection, openRequestIds, collapsedIds }
  } catch {
    return empty
  }
}

interface CollectionsViewProps {
  collections: Collection[]
  requestTimeoutMs: number
  activeEnvironment?: Environment
  isActive?: boolean
  dirtyRequestIds?: ReadonlySet<string>
  pendingRequestId?: string | null
  openImportCounter?: number
  onConsumePendingRequest?: () => void
  onMarkRequestDirty?: (requestId: string) => void
  onChange: (mutator: (collections: Collection[]) => void) => void
  onSend: (request: RequestDefinition, runId: string) => Promise<ExecuteRequestResult>
  onCancel: (runId: string) => void
  onUpdateVariable?: UpdateVariableFn
  onNotify?: (message: string) => void
  onOpenMockServer?: (collectionId: string) => void
}

interface ActiveTreeMenu {
  kind: 'collection' | 'folder' | 'request'
  id: string
  rect: { left: number; top: number; bottom: number; right: number }
}

interface FolderTreeProps {
  folder: CollectionFolder
  depth: number
  selection: Selection | null
  filterTerm: string
  collapsedIds: Record<string, boolean>
  activeMenuId: string | null
  draggedRequestId: string | null
  dropTargetKey: string | null
  onToggle: (id: string) => void
  onSelect: (selection: Selection) => void
  onOpenMenu: (kind: 'folder' | 'request', id: string, button: HTMLButtonElement) => void
  onDragStartRequest: (requestId: string) => void
  onDragEndRequest: () => void
  onDragHoverTarget: (key: string | null) => void
  onDropOnContainer: (containerId: string) => void
  onDropBeforeRequest: (beforeRequestId: string) => void
}

const FORMAT_LABELS: Record<ImportCollectionResult['format'], string> = {
  postman: 'Postman Collection',
  openapi: 'OpenAPI 3.x',
  perseid: 'Perseid Collection',
  curl: 'cURL Command'
}

function countContainerRequests(container: Pick<Collection, 'folders' | 'requests'>): number {
  let total = container.requests.length
  for (const folder of container.folders) {
    total += countContainerRequests(folder)
  }
  return total
}

function collectContainerIds(collections: Collection[]): string[] {
  const ids: string[] = []
  function walkFolders(folders: CollectionFolder[]) {
    for (const folder of folders) {
      if (folder.requests.length > 0 || folder.folders.length > 0) ids.push(folder.id)
      walkFolders(folder.folders)
    }
  }
  for (const collection of collections) {
    if (collection.requests.length > 0 || collection.folders.length > 0) ids.push(collection.id)
    walkFolders(collection.folders)
  }
  return ids
}

function countContainerFolders(container: Pick<Collection, 'folders'>): number {
  let total = container.folders.length
  for (const folder of container.folders) {
    total += countContainerFolders(folder)
  }
  return total
}

function collectContainerRequestIds(container: Pick<Collection, 'folders' | 'requests'>): Set<string> {
  const ids = new Set<string>()
  const walk = (node: Pick<Collection, 'folders' | 'requests'>) => {
    for (const req of node.requests) ids.add(req.id)
    for (const folder of node.folders) walk(folder)
  }
  walk(container)
  return ids
}

function downloadJsonFile(filename: string, content: string) {
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

function slugifyName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'collection'
}

function MoreDotsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <circle cx="8" cy="3.5" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="8" cy="12.5" r="1.3" />
    </svg>
  )
}

function TreeChevron({ expanded }: { expanded: boolean }) {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {expanded ? <path d="M2.5 4.25L6 7.75l3.5-3.5" /> : <path d="M4.25 2.5L7.75 6l-3.5 3.5" />}
    </svg>
  )
}

function CollectionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 6h5M5.5 9h5" />
    </svg>
  )
}

function FolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.25A1.25 1.25 0 0 1 3.25 3H6.4l1.4 1.5h4.95A1.25 1.25 0 0 1 14 5.75v6A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75v-7.5z" />
    </svg>
  )
}

function CollapseAllIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {collapsed ? (
        <>
          <path d="M4.5 6L8 2.5 11.5 6" />
          <path d="M4.5 10L8 13.5 11.5 10" />
        </>
      ) : (
        <>
          <path d="M4.5 3.5L8 7l3.5-3.5" />
          <path d="M4.5 12.5L8 9l3.5 3.5" />
        </>
      )}
    </svg>
  )
}

function requestMatches(request: RequestDefinition, term: string): boolean {
  if (!term) return true
  return (
    request.name.toLowerCase().includes(term) ||
    request.method.toLowerCase().includes(term) ||
    request.url.toLowerCase().includes(term)
  )
}

function folderMatches(folder: CollectionFolder, term: string): boolean {
  if (!term) return true
  if (folder.name.toLowerCase().includes(term)) return true
  return (
    folder.requests.some((request) => requestMatches(request, term)) ||
    folder.folders.some((nested) => folderMatches(nested, term))
  )
}

function collectionMatches(collection: Collection, term: string): boolean {
  if (!term) return true
  if (collection.name.toLowerCase().includes(term)) return true
  return (
    collection.requests.some((request) => requestMatches(request, term)) ||
    collection.folders.some((folder) => folderMatches(folder, term))
  )
}

function ContainerInheritanceEditor({
  auth,
  headers,
  environment,
  onUpdateVariable,
  onChangeAuth,
  onChangeHeaders
}: {
  auth?: AuthConfig
  headers?: KeyValue[]
  environment?: Environment
  onUpdateVariable?: UpdateVariableFn
  onChangeAuth: (next: AuthConfig) => void
  onChangeHeaders: (next: KeyValue[]) => void
}) {
  const effectiveAuth: AuthConfig = auth ?? { type: 'none' }
  const effectiveHeaders = headers ?? []
  const secrets = environment?.variables.filter((v) => v.secret && v.enabled) ?? []

  return (
    <div className="container-inheritance-grid">
      <section className="inheritance-card">
        <div className="inheritance-card-head">
          <div>
            <h3>Shared authentication</h3>
            <small>Child requests set to “Inherit from parent” automatically use this auth.</small>
          </div>
        </div>
        <div className="auth-editor">
          <label className="field auth-type-field">
            <span>Authentication</span>
            <select
              value={effectiveAuth.type === 'inherit' ? 'none' : effectiveAuth.type}
              onChange={(event) => {
                const firstSecret = secrets[0]?.id ?? ''
                const type = event.target.value
                const next: AuthConfig = type === 'basic'
                  ? { type: 'basic', username: '', passwordSecretId: firstSecret }
                  : type === 'bearer'
                    ? { type: 'bearer', tokenSecretId: firstSecret }
                    : type === 'apiKey'
                      ? { type: 'apiKey', key: 'X-API-Key', placement: 'header', valueSecretId: firstSecret }
                      : type === 'oauth2'
                        ? createDefaultOAuth2Auth(firstSecret)
                        : { type: 'none' }
                onChangeAuth(next)
              }}
            >
              <option value="none">No shared auth</option>
              <option value="basic">Basic Auth</option>
              <option value="bearer">Bearer Token</option>
              <option value="apiKey">API Key</option>
              <option value="oauth2">OAuth 2.0 (Client Credentials / PKCE)</option>
            </select>
          </label>
          {effectiveAuth.type === 'bearer' && (
            <label className="field">
              <span>Bearer token secret</span>
              <select
                value={effectiveAuth.tokenSecretId}
                onChange={(event) => onChangeAuth({ type: 'bearer', tokenSecretId: event.target.value })}
              >
                <option value="">{secrets.length === 0 ? 'Add a secret variable first' : 'Choose secret variable'}</option>
                {secrets.map((s) => <option value={s.id} key={s.id}>{s.key || 'Unnamed secret'}</option>)}
              </select>
            </label>
          )}
          {effectiveAuth.type === 'basic' && (
            <div className="auth-fields">
              <label className="field">
                <span>Username</span>
                <input
                  value={effectiveAuth.username}
                  onChange={(event) => onChangeAuth({ ...effectiveAuth, username: event.target.value })}
                />
              </label>
              <label className="field">
                <span>Password secret</span>
                <select
                  value={effectiveAuth.passwordSecretId}
                  onChange={(event) => onChangeAuth({ ...effectiveAuth, passwordSecretId: event.target.value })}
                >
                  <option value="">{secrets.length === 0 ? 'Add a secret variable first' : 'Choose secret variable'}</option>
                  {secrets.map((s) => <option value={s.id} key={s.id}>{s.key || 'Unnamed secret'}</option>)}
                </select>
              </label>
            </div>
          )}
          {effectiveAuth.type === 'apiKey' && (
            <div className="auth-fields">
              <label className="field">
                <span>Key name</span>
                <input
                  value={effectiveAuth.key}
                  onChange={(event) => onChangeAuth({ ...effectiveAuth, key: event.target.value })}
                />
              </label>
              <label className="field">
                <span>Add to</span>
                <select
                  value={effectiveAuth.placement}
                  onChange={(event) => onChangeAuth({ ...effectiveAuth, placement: event.target.value as 'header' | 'query' })}
                >
                  <option value="header">Header</option>
                  <option value="query">Query params</option>
                </select>
              </label>
              <label className="field">
                <span>API key secret</span>
                <select
                  value={effectiveAuth.valueSecretId}
                  onChange={(event) => onChangeAuth({ ...effectiveAuth, valueSecretId: event.target.value })}
                >
                  <option value="">{secrets.length === 0 ? 'Add a secret variable first' : 'Choose secret variable'}</option>
                  {secrets.map((s) => <option value={s.id} key={s.id}>{s.key || 'Unnamed secret'}</option>)}
                </select>
              </label>
            </div>
          )}
          {effectiveAuth.type === 'oauth2' && (
            <OAuth2AuthEditor
              auth={effectiveAuth}
              environment={environment}
              onUpdateVariable={onUpdateVariable}
              onChange={(next) => onChangeAuth(next)}
            />
          )}
        </div>
      </section>

      <section className="inheritance-card">
        <div className="inheritance-card-head">
          <div>
            <h3>Shared headers ({effectiveHeaders.length})</h3>
            <small>Merged automatically into every child request (child headers with the same name override).</small>
          </div>
          <button
            type="button"
            className="button button-small button-secondary"
            onClick={() => onChangeHeaders([...effectiveHeaders, { id: createId(), key: '', value: '', enabled: true }])}
          >
            + Add header
          </button>
        </div>
        {effectiveHeaders.length === 0 ? (
          <div className="empty-rows">No shared headers configured yet.</div>
        ) : (
          <div className="kv-table">
            <div className="kv-table-head">
              <span>On</span>
              <span>Header</span>
              <span>Value</span>
              <span />
            </div>
            {effectiveHeaders.map((field, index) => (
              <div className="key-value-row" key={field.id}>
                <input
                  type="checkbox"
                  aria-label={`Enable shared header ${field.key || index + 1}`}
                  checked={field.enabled}
                  onChange={(event) => {
                    const enabled = event.target.checked
                    onChangeHeaders(effectiveHeaders.map((f, i) => (i === index ? { ...f, enabled } : f)))
                  }}
                />
                <input
                  aria-label="Shared header key"
                  placeholder="X-Tenant-Id"
                  value={field.key}
                  onChange={(event) => {
                    const key = event.target.value
                    onChangeHeaders(effectiveHeaders.map((f, i) => (i === index ? { ...f, key } : f)))
                  }}
                />
                <VariableInput
                  ariaLabel="Shared header value"
                  placeholder="Value / {{variables}}"
                  value={field.value}
                  environment={environment}
                  onUpdateVariable={onUpdateVariable}
                  onChange={(value) => {
                    onChangeHeaders(effectiveHeaders.map((f, i) => (i === index ? { ...f, value } : f)))
                  }}
                />
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Remove shared header"
                  onClick={() => onChangeHeaders(effectiveHeaders.filter((_, i) => i !== index))}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function FolderTree({
  folder,
  depth,
  selection,
  filterTerm,
  collapsedIds,
  activeMenuId,
  draggedRequestId,
  dropTargetKey,
  onToggle,
  onSelect,
  onOpenMenu,
  onDragStartRequest,
  onDragEndRequest,
  onDragHoverTarget,
  onDropOnContainer,
  onDropBeforeRequest
}: FolderTreeProps) {
  if (!folderMatches(folder, filterTerm)) return null
  const folderNameMatches = !filterTerm || folder.name.toLowerCase().includes(filterTerm)
  const visibleRequests = folderNameMatches
    ? folder.requests
    : folder.requests.filter((request) => requestMatches(request, filterTerm))
  const hasChildren = folder.requests.length > 0 || folder.folders.length > 0
  const isExpanded = Boolean(filterTerm) || !collapsedIds[folder.id]
  const totalRequests = countContainerRequests(folder)
  const isSelected = selection?.id === folder.id
  const folderMenuOpen = activeMenuId === folder.id
  const folderDropKey = `container:${folder.id}`

  return (
    <>
      <div
        className={`tree-branch folder-branch ${isSelected ? 'selected' : ''} ${folderMenuOpen ? 'is-menu-open' : ''} ${dropTargetKey === folderDropKey ? 'is-drop-target' : ''}`}
        style={{ paddingLeft: `${4 + depth * 12}px` }}
        onDragOver={(event) => {
          if (!draggedRequestId) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
          onDragHoverTarget(folderDropKey)
        }}
        onDragLeave={() => {
          if (dropTargetKey === folderDropKey) onDragHoverTarget(null)
        }}
        onDrop={(event) => {
          event.preventDefault()
          onDropOnContainer(folder.id)
        }}
      >
        {hasChildren ? (
          <button
            type="button"
            className="tree-toggle"
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${folder.name}`}
            onClick={() => onToggle(folder.id)}
          >
            <TreeChevron expanded={isExpanded} />
          </button>
        ) : (
          <span className="tree-toggle-spacer" aria-hidden="true" />
        )}
        <button
          type="button"
          className={`tree-row folder-row ${isSelected ? 'selected' : ''}`}
          aria-current={isSelected ? 'true' : undefined}
          onClick={() => onSelect({ type: 'folder', id: folder.id })}
          onDoubleClick={() => { if (hasChildren) onToggle(folder.id) }}
        >
          <span className="tree-icon"><FolderIcon /></span>
          <span className="tree-label">{folder.name}</span>
          {totalRequests > 0 && <span className="tree-count">{totalRequests}</span>}
        </button>
        <button
          type="button"
          className={`tree-menu-trigger ${folderMenuOpen ? 'is-open' : ''}`}
          aria-label={`Folder actions for ${folder.name}`}
          aria-haspopup="menu"
          aria-expanded={folderMenuOpen}
          onClick={(event) => {
            event.stopPropagation()
            onOpenMenu('folder', folder.id, event.currentTarget)
          }}
        >
          <MoreDotsIcon />
        </button>
      </div>
      {isExpanded && visibleRequests.map((request) => {
        const reqSelected = selection?.id === request.id
        const reqMenuOpen = activeMenuId === request.id
        const reqDropKey = `request:${request.id}`
        return (
          <div
            className={`tree-request-wrap ${reqSelected ? 'selected' : ''} ${reqMenuOpen ? 'is-menu-open' : ''} ${dropTargetKey === reqDropKey ? 'is-drop-before' : ''}`}
            key={request.id}
            draggable
            onDragStart={(event) => {
              event.dataTransfer.effectAllowed = 'move'
              event.dataTransfer.setData('text/plain', request.id)
              onDragStartRequest(request.id)
            }}
            onDragEnd={onDragEndRequest}
            onDragOver={(event) => {
              if (!draggedRequestId || draggedRequestId === request.id) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              onDragHoverTarget(reqDropKey)
            }}
            onDragLeave={() => {
              if (dropTargetKey === reqDropKey) onDragHoverTarget(null)
            }}
            onDrop={(event) => {
              event.preventDefault()
              onDropBeforeRequest(request.id)
            }}
          >
            <button
              type="button"
              className={`tree-row request-row ${reqSelected ? 'selected' : ''}`}
              aria-current={reqSelected ? 'true' : undefined}
              style={{ paddingLeft: `${28 + depth * 12}px` }}
              onClick={() => onSelect({ type: 'request', id: request.id })}
            >
              <span className={`method-badge method-${request.method.toLowerCase()}`}>{request.method}</span>
              <span className="tree-label">{request.name}</span>
            </button>
            <button
              type="button"
              className={`tree-menu-trigger ${reqMenuOpen ? 'is-open' : ''}`}
              aria-label={`Request actions for ${request.name}`}
              aria-haspopup="menu"
              aria-expanded={reqMenuOpen}
              onClick={(event) => {
                event.stopPropagation()
                onOpenMenu('request', request.id, event.currentTarget)
              }}
            >
              <MoreDotsIcon />
            </button>
          </div>
        )
      })}
      {isExpanded && folder.folders.map((nested) => (
        <FolderTree
          folder={nested}
          depth={depth + 1}
          selection={selection}
          filterTerm={folderNameMatches ? '' : filterTerm}
          collapsedIds={collapsedIds}
          activeMenuId={activeMenuId}
          draggedRequestId={draggedRequestId}
          dropTargetKey={dropTargetKey}
          onToggle={onToggle}
          onSelect={onSelect}
          onOpenMenu={onOpenMenu}
          onDragStartRequest={onDragStartRequest}
          onDragEndRequest={onDragEndRequest}
          onDragHoverTarget={onDragHoverTarget}
          onDropOnContainer={onDropOnContainer}
          onDropBeforeRequest={onDropBeforeRequest}
          key={nested.id}
        />
      ))}
    </>
  )
}

interface ImportCollectionPanelProps {
  defaultTimeoutMs: number
  onImport: (result: ImportCollectionResult) => void
  onClose: () => void
}

function ImportCollectionPanel({ defaultTimeoutMs, onImport, onClose }: ImportCollectionPanelProps) {
  const [rawContent, setRawContent] = useState('')
  const [nameOverride, setNameOverride] = useState('')
  const [fileName, setFileName] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const inspection = useMemo<{ result: ImportCollectionResult | null; error: string | null }>(() => {
    if (!rawContent.trim()) return { result: null, error: null }
    try {
      const result = importCollectionContent(rawContent, {
        defaultTimeoutMs,
        nameOverride: nameOverride.trim() || undefined
      })
      return { result, error: null }
    } catch (reason) {
      return {
        result: null,
        error: reason instanceof Error ? reason.message : 'Unable to parse collection input.'
      }
    }
  }, [rawContent, nameOverride, defaultTimeoutMs])

  async function loadFile(file: File | undefined) {
    if (!file) return
    setFileError(null)
    if (file.size > 10 * 1024 * 1024) {
      setFileError('File exceeds the 10 MB import limit.')
      return
    }
    try {
      const text = await file.text()
      setRawContent(text)
      setFileName(file.name)
    } catch {
      setFileError('Unable to read the selected file.')
    }
  }

  async function handleChooseCollectionFile() {
    if (window.perseid?.pickTextFile) {
      setFileError(null)
      try {
        const result = await window.perseid.pickTextFile({
          title: 'Choose collection file',
          filterLabel: 'JSON & YAML Files (*.json;*.yaml;*.yml)',
          filterGlob: '*.json;*.yaml;*.yml',
          maxBytes: 10 * 1024 * 1024
        })
        if (result.cancelled) return
        if (result.error) {
          setFileError(result.error)
          return
        }
        setRawContent(result.content ?? '')
        setFileName(result.fileName ?? result.filePath ?? null)
      } catch {
        setFileError('Unable to read the selected file.')
      }
      return
    }
    fileInputRef.current?.click()
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    setDragging(false)
    const file = event.dataTransfer.files?.[0]
    void loadFile(file)
  }

  function commitImport() {
    if (!rawContent.trim()) return
    try {
      const freshResult = importCollectionContent(rawContent, {
        defaultTimeoutMs,
        nameOverride: nameOverride.trim() || undefined
      })
      onImport(freshResult)
    } catch (reason) {
      setFileError(reason instanceof Error ? reason.message : 'Unable to import collection.')
    }
  }

  const displayError = fileError ?? inspection.error

  return (
    <div className="editor-content import-panel">
      <div className="editor-heading">
        <div><h2>Import collection</h2></div>
        <button type="button" className="button button-secondary" onClick={onClose}>Cancel</button>
      </div>

      <div className="import-formats">
        <strong>Supported formats</strong>
        <p>Postman Collection v2.0 / v2.1 (JSON), OpenAPI 3.x (JSON or YAML), Perseid collection JSON, and cURL commands.</p>
      </div>

      <div
        className={`import-dropzone ${dragging ? 'is-dragging' : ''}`}
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          className="sr-only"
          aria-label="Choose collection file"
          accept=".json,.yaml,.yml,application/json,text/yaml,application/x-yaml"
          onChange={(event) => {
            const file = event.target.files?.[0]
            void loadFile(file)
            event.target.value = ''
          }}
        />
        <div className="import-dropzone-copy">
          <strong>{fileName ? `Loaded: ${fileName}` : 'Drop a JSON or YAML file here'}</strong>
          <p>{fileName ? 'You can edit the source below or choose another file.' : 'Or browse your computer to import a saved spec or Postman export.'}</p>
        </div>
        <div className="button-row">
          <button type="button" className="button button-secondary" onClick={() => { void handleChooseCollectionFile() }}>
            Choose file
          </button>
          {(fileName || rawContent) && (
            <button
              type="button"
              className="button button-small button-secondary"
              onClick={() => {
                setRawContent('')
                setFileName(null)
                setFileError(null)
              }}
            >
              Clear
            </button>
          )}
        </div>
      </div>

      <div className="form-grid">
        <label className="field narrow-field-wide">
          <span>Collection name override (optional)</span>
          <input
            aria-label="Collection name override"
            placeholder="Leave blank to use name from file"
            value={nameOverride}
            onChange={(event) => setNameOverride(event.target.value)}
          />
        </label>

        <label className="field">
          <span>Paste JSON, YAML, or cURL</span>
          <textarea
            className="import-textarea"
            aria-label="Collection JSON, YAML, or cURL content"
            rows={10}
            spellCheck={false}
            placeholder={'curl -X POST https://api.example.com/users \\\n  -H "Content-Type: application/json" \\\n  -d \'{"name": "Ada"}\'\n\n— or paste Postman / OpenAPI JSON or YAML'}
            value={rawContent}
            onChange={(event) => {
              setRawContent(event.target.value)
              setFileError(null)
            }}
          />
        </label>
      </div>

      {displayError && (
        <div className="import-error" role="alert">
          Error: {displayError}
        </div>
      )}

      {inspection.result && !fileError && (
        <div className="import-preview" role="status">
          <div className="import-preview-header">
            <strong>Ready to import</strong>
            <span className="active-badge">{FORMAT_LABELS[inspection.result.format]}</span>
          </div>
          <dl className="import-stats">
            <div>
              <dt>Collections</dt>
              <dd>{inspection.result.collections.length}</dd>
            </div>
            <div>
              <dt>Folders</dt>
              <dd>{inspection.result.folderCount}</dd>
            </div>
            <div>
              <dt>Requests</dt>
              <dd>{inspection.result.requestCount}</dd>
            </div>
          </dl>
          <p className="import-preview-names">
            Importing: {inspection.result.collections.map((item) => item.name).join(', ')}
          </p>
          {inspection.result.warnings.length > 0 && (
            <div className="import-warnings">
              <strong>Notes ({inspection.result.warnings.length})</strong>
              <ul>
                {inspection.result.warnings.map((warning, index) => (
                  <li key={`${index}-${warning}`}>{warning}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div className="import-actions">
        <button
          type="button"
          className="button"
          disabled={!inspection.result || Boolean(fileError)}
          onClick={commitImport}
        >
          Import collection
        </button>
        <button type="button" className="button button-secondary" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  )
}

export function CollectionsView({
  collections,
  requestTimeoutMs,
  activeEnvironment,
  isActive = true,
  dirtyRequestIds,
  pendingRequestId,
  openImportCounter,
  onConsumePendingRequest,
  onMarkRequestDirty,
  onChange,
  onSend,
  onCancel,
  onUpdateVariable,
  onNotify,
  onOpenMockServer
}: CollectionsViewProps) {
  const initialUi = useMemo(() => loadCollectionsUiState(collections), [])
  const [selection, setSelection] = useState<Selection | null>(initialUi.selection)
  const [openRequestIds, setOpenRequestIds] = useState<string[]>(initialUi.openRequestIds)
  const [importing, setImporting] = useState(false)
  const [importingCurl, setImportingCurl] = useState(false)
  const [curlInput, setCurlInput] = useState('')
  const [curlError, setCurlError] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [collapsedIds, setCollapsedIds] = useState<Record<string, boolean>>(initialUi.collapsedIds)
  const [activeMenu, setActiveMenu] = useState<ActiveTreeMenu | null>(null)
  const [pendingDelete, setPendingDelete] = useState<DeleteConfirmationTarget | null>(null)
  const [draggedRequestId, setDraggedRequestId] = useState<string | null>(null)
  const [dropTargetKey, setDropTargetKey] = useState<string | null>(null)
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null)
  const [dropTabId, setDropTabId] = useState<string | null>(null)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => loadSidebarWidth())
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const lastImportCounterRef = useRef(openImportCounter ?? 0)
  const filterTerm = filter.trim().toLowerCase()

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      window.localStorage.setItem(COLLECTIONS_SIDEBAR_WIDTH_KEY, String(sidebarWidth))
    } catch {
      // Ignore storage write errors
    }
  }, [sidebarWidth])

  useEffect(() => {
    if (!activeMenu) return
    function handleClose() {
      setActiveMenu(null)
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        setActiveMenu(null)
      }
    }
    window.addEventListener('click', handleClose)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleClose)
    return () => {
      window.removeEventListener('click', handleClose)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleClose)
    }
  }, [activeMenu])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const payload: PersistedCollectionsUiState = {
        selection,
        openRequestIds,
        collapsedIds
      }
      window.localStorage.setItem(COLLECTIONS_UI_STORAGE_KEY, JSON.stringify(payload))
    } catch {
      // Ignore storage quota or private-mode errors
    }
  }, [selection, openRequestIds, collapsedIds])
  const visibleCollections = useMemo(
    () => collections.filter((collection) => collectionMatches(collection, filterTerm)),
    [collections, filterTerm]
  )
  const collapsibleIds = useMemo(() => collectContainerIds(collections), [collections])
  const allCollapsed = collapsibleIds.length > 0 && collapsibleIds.every((id) => collapsedIds[id])

  const openRequests = useMemo(
    () =>
      openRequestIds
        .map((id) => findRequest(collections, id))
        .filter((req): req is RequestDefinition => Boolean(req)),
    [collections, openRequestIds]
  )

  useEffect(() => {
    if (!pendingRequestId) return
    const target = findRequest(collections, pendingRequestId)
    if (target) {
      setImporting(false)
      setImportingCurl(false)
      setSelection({ type: 'request', id: target.id })
      setOpenRequestIds((current) => (current.includes(target.id) ? current : [...current, target.id]))
      onConsumePendingRequest?.()
    }
  }, [pendingRequestId, collections, onConsumePendingRequest])

  useEffect(() => {
    if (openImportCounter && openImportCounter !== lastImportCounterRef.current) {
      lastImportCounterRef.current = openImportCounter
      setImporting(true)
    }
  }, [openImportCounter])

  function closeRequestTab(id: string) {
    setOpenRequestIds((current) => {
      const idx = current.indexOf(id)
      const next = current.filter((item) => item !== id)
      if (selection?.type === 'request' && selection.id === id) {
        const fallbackId = next[Math.min(idx, next.length - 1)]
        setSelection(fallbackId ? { type: 'request', id: fallbackId } : null)
      }
      return next
    })
  }

  const activeRequestTabRef = useRef<string | null>(null)
  activeRequestTabRef.current = !importing && selection?.type === 'request' ? selection.id : null

  useEffect(() => {
    if (!isActive) return
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'w' && activeRequestTabRef.current) {
        event.preventDefault()
        closeRequestTab(activeRequestTabRef.current)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isActive, selection])

  const selectedCollection = selection?.type === 'collection'
    ? collections.find((collection) => collection.id === selection.id)
    : undefined
  const selectedFolder = selection?.type === 'folder' ? findFolder(collections, selection.id) : undefined
  const selectedRequest = selection?.type === 'request' ? findRequest(collections, selection.id) : undefined
  const selectedContainer = selection && selection.type !== 'request'
    ? findContainer(collections, selection.id)
    : undefined

  function toggleExpanded(id: string) {
    setCollapsedIds((current) => ({ ...current, [id]: !current[id] }))
  }

  function expandContainer(id: string) {
    setCollapsedIds((current) => {
      if (!current[id]) return current
      const next = { ...current }
      delete next[id]
      return next
    })
  }

  function toggleAllContainers() {
    if (allCollapsed) {
      setCollapsedIds({})
    } else {
      const next: Record<string, boolean> = {}
      for (const id of collapsibleIds) next[id] = true
      setCollapsedIds(next)
    }
  }

  function openRequestInTab(id: string) {
    setImporting(false)
    setImportingCurl(false)
    setCurlError(null)
    setSelection({ type: 'request', id })
    setOpenRequestIds((current) => (current.includes(id) ? current : [...current, id]))
  }

  function selectItem(next: Selection) {
    if (next.type === 'request') {
      openRequestInTab(next.id)
      return
    }
    setImporting(false)
    setImportingCurl(false)
    setCurlError(null)
    setSelection(next)
  }

  function addCollection() {
    const collection = createCollection()
    onChange((draft) => { draft.push(collection) })
    setImporting(false)
    setImportingCurl(false)
    setSelection({ type: 'collection', id: collection.id })
  }

  function handleImported(result: ImportCollectionResult) {
    onChange((draft) => { draft.push(...result.collections) })
    setImporting(false)
    const first = result.collections[0]
    if (first) {
      expandContainer(first.id)
      setSelection({ type: 'collection', id: first.id })
    }
    const label = result.collections.length === 1
      ? `"${first.name}"`
      : `${result.collections.length} collections`
    const suffix = result.warnings.length > 0 ? ` (${result.warnings.length} notes)` : ''
    onNotify?.(`Imported ${label}: ${result.requestCount} requests from ${FORMAT_LABELS[result.format]}${suffix}.`)
  }

  function openTreeMenu(kind: 'collection' | 'folder' | 'request', id: string, button: HTMLButtonElement) {
    setActiveMenu((current) => {
      if (current && current.kind === kind && current.id === id) return null
      const rect = button.getBoundingClientRect()
      return {
        kind,
        id,
        rect: { left: rect.left, top: rect.top, bottom: rect.bottom, right: rect.right }
      }
    })
  }

  function addFolderTo(containerId: string) {
    const folder = createFolder()
    onChange((draft) => { findContainer(draft, containerId)?.folders.push(folder) })
    expandContainer(containerId)
    setSelection({ type: 'folder', id: folder.id })
  }

  function addRequestTo(containerId: string) {
    const request = createRequest(requestTimeoutMs)
    onChange((draft) => { findContainer(draft, containerId)?.requests.push(request) })
    expandContainer(containerId)
    openRequestInTab(request.id)
  }

  function addFolder() {
    if (!selectedContainer) return
    addFolderTo(selectedContainer.id)
  }

  function addRequest() {
    if (!selectedContainer) return
    addRequestTo(selectedContainer.id)
  }

  function duplicateCollectionById(collectionId: string) {
    const target = collections.find((entry) => entry.id === collectionId)
    if (!target) return
    const copy = cloneCollection(target)
    onChange((draft) => { insertCollectionCopy(draft, collectionId, copy) })
    expandContainer(copy.id)
    setSelection({ type: 'collection', id: copy.id })
    onNotify?.(`Duplicated collection "${target.name}".`)
  }

  function duplicateFolderById(folderId: string) {
    const target = findFolder(collections, folderId)
    if (!target) return
    const copy = cloneFolder(target)
    onChange((draft) => { insertFolderCopy(draft, folderId, copy) })
    expandContainer(copy.id)
    setSelection({ type: 'folder', id: copy.id })
    onNotify?.(`Duplicated folder "${target.name}".`)
  }

  function duplicateRequestById(requestId: string) {
    const target = findRequest(collections, requestId)
    if (!target) return
    const copy = cloneRequest(target)
    onChange((draft) => { insertRequestCopy(draft, requestId, copy) })
    openRequestInTab(copy.id)
    onNotify?.(`Duplicated request "${target.name}".`)
  }

  function exportCollectionAsJson(collectionId: string) {
    const target = collections.find((entry) => entry.id === collectionId)
    if (!target) return
    const json = JSON.stringify({ collection: target }, null, 2)
    downloadJsonFile(`${slugifyName(target.name)}.perseid.json`, json)
    onNotify?.(`Exported "${target.name}" as Perseid JSON.`)
  }

  async function exportCollectionAsOpenApi(collectionId: string) {
    const target = collections.find((entry) => entry.id === collectionId)
    if (!target) return
    try {
      if (window.perseid?.exportOpenApi) {
        const spec = await window.perseid.exportOpenApi({ collection: target })
        downloadJsonFile(`${slugifyName(target.name)}.openapi.json`, spec)
        onNotify?.(`Exported "${target.name}" as OpenAPI JSON.`)
      } else {
        exportCollectionAsJson(collectionId)
      }
    } catch (reason) {
      onNotify?.(reason instanceof Error ? `Export failed: ${reason.message}` : 'Unable to export OpenAPI document.')
    }
  }

  function askDeleteCollection(collectionId: string) {
    const target = collections.find((entry) => entry.id === collectionId)
    if (!target) return
    const reqCount = countContainerRequests(target)
    const folderCount = countContainerFolders(target)
    const parts: string[] = []
    if (folderCount > 0) parts.push(`${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}`)
    if (reqCount > 0) parts.push(`${reqCount} ${reqCount === 1 ? 'request' : 'requests'}`)
    const detail = parts.length > 0
      ? `This will permanently remove ${parts.join(' and ')} inside this collection.`
      : 'This empty collection will be removed from your workspace.'
    setPendingDelete({ kind: 'collection', id: target.id, name: target.name, detail })
  }

  function askDeleteFolder(folderId: string) {
    const target = findFolder(collections, folderId)
    if (!target) return
    const reqCount = countContainerRequests(target)
    const folderCount = countContainerFolders(target)
    const parts: string[] = []
    if (folderCount > 0) parts.push(`${folderCount} nested ${folderCount === 1 ? 'folder' : 'folders'}`)
    if (reqCount > 0) parts.push(`${reqCount} ${reqCount === 1 ? 'request' : 'requests'}`)
    const detail = parts.length > 0
      ? `This will permanently remove ${parts.join(' and ')} inside this folder.`
      : 'This empty folder will be removed from its collection.'
    setPendingDelete({ kind: 'folder', id: target.id, name: target.name, detail })
  }

  function askDeleteRequest(requestId: string) {
    const target = findRequest(collections, requestId)
    if (!target) return
    setPendingDelete({
      kind: 'request',
      id: target.id,
      name: `${target.method} ${target.name}`,
      detail: target.url
        ? `This saved request (${target.url}) will be permanently removed.`
        : 'This saved request will be permanently removed from its collection.'
    })
  }

  function confirmDelete(target: DeleteConfirmationTarget) {
    setPendingDelete(null)
    if (target.kind === 'request') {
      onChange((draft) => { removeRequest(draft, target.id) })
      closeRequestTab(target.id)
      onNotify?.(`Deleted request "${target.name}".`)
      return
    }
    if (target.kind === 'folder') {
      const folder = findFolder(collections, target.id)
      const removedRequestIds = folder ? collectContainerRequestIds(folder) : new Set<string>()
      onChange((draft) => { removeFolder(draft, target.id) })
      setOpenRequestIds((current) => current.filter((id) => !removedRequestIds.has(id)))
      if (selection && (selection.id === target.id || (selection.type === 'request' && removedRequestIds.has(selection.id)))) {
        setSelection(null)
      }
      onNotify?.(`Deleted folder "${target.name}".`)
      return
    }
    const collection = collections.find((entry) => entry.id === target.id)
    const removedRequestIds = collection ? collectContainerRequestIds(collection) : new Set<string>()
    onChange((draft) => {
      const index = draft.findIndex((entry) => entry.id === target.id)
      if (index >= 0) draft.splice(index, 1)
    })
    setOpenRequestIds((current) => current.filter((id) => !removedRequestIds.has(id)))
    if (selection && (selection.id === target.id || (selection.type === 'request' && removedRequestIds.has(selection.id)))) {
      setSelection(null)
    }
    onNotify?.(`Deleted collection "${target.name}".`)
  }

  function importCurlIntoContainer() {
    if (!selectedContainer) return
    try {
      const parsed = parseCurlCommand(curlInput, { defaultTimeoutMs: requestTimeoutMs })
      onChange((draft) => { findContainer(draft, selectedContainer.id)?.requests.push(parsed.request) })
      expandContainer(selectedContainer.id)
      setImportingCurl(false)
      setCurlInput('')
      setCurlError(null)
      openRequestInTab(parsed.request.id)
      const note = parsed.warnings.length > 0 ? ` (${parsed.warnings.length} note${parsed.warnings.length === 1 ? '' : 's'})` : ''
      onNotify?.(`Imported cURL request "${parsed.request.name}"${note}.`)
    } catch (reason) {
      setCurlError(reason instanceof Error ? reason.message : 'Unable to parse cURL command.')
    }
  }

  function handleDropOnContainer(containerId: string) {
    if (!draggedRequestId) return
    const reqId = draggedRequestId
    setDraggedRequestId(null)
    setDropTargetKey(null)
    onChange((draft) => {
      moveRequest(draft, reqId, { containerId })
    })
    expandContainer(containerId)
  }

  function handleDropBeforeRequest(beforeRequestId: string) {
    if (!draggedRequestId || draggedRequestId === beforeRequestId) return
    const reqId = draggedRequestId
    setDraggedRequestId(null)
    setDropTargetKey(null)
    onChange((draft) => {
      moveRequest(draft, reqId, { beforeRequestId })
    })
  }

  function duplicateSelectedRequest() {
    if (!selectedRequest) return
    duplicateRequestById(selectedRequest.id)
  }

  function addQuickRequestTab() {
    const parentId =
      (selectedRequest ? findRequestParentId(collections, selectedRequest.id) : undefined) ??
      selectedContainer?.id ??
      collections[0]?.id

    if (parentId) {
      addRequestTo(parentId)
      return
    }

    const col = createCollection()
    const req = createRequest(requestTimeoutMs)
    col.requests.push(req)
    onChange((draft) => { draft.push(col) })
    expandContainer(col.id)
    openRequestInTab(req.id)
  }

  function reorderTabs(sourceId: string, targetId: string) {
    if (sourceId === targetId) return
    setOpenRequestIds((current) => {
      const fromIdx = current.indexOf(sourceId)
      const toIdx = current.indexOf(targetId)
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return current
      const next = [...current]
      const [moved] = next.splice(fromIdx, 1)
      next.splice(toIdx, 0, moved)
      return next
    })
  }

  return (
    <div
      className={`workspace-grid ${resizingSidebar ? 'is-resizing' : ''}`}
      style={{ '--panel-width': `${sidebarWidth}px` } as CSSProperties}
    >
      <section className="collection-panel">
        <div
          className="pane-resizer pane-resizer-right"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize collections sidebar"
          title="Drag to resize · Double-click to reset"
          onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
          onPointerDown={(event) => {
            event.preventDefault()
            const startX = event.clientX
            const startWidth = sidebarWidth
            setResizingSidebar(true)
            const target = event.currentTarget
            target.setPointerCapture(event.pointerId)
            const onMove = (moveEvent: PointerEvent) => {
              const delta = moveEvent.clientX - startX
              setSidebarWidth(Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(startWidth + delta))))
            }
            const onUp = () => {
              setResizingSidebar(false)
              target.removeEventListener('pointermove', onMove)
              target.removeEventListener('pointerup', onUp)
              target.removeEventListener('pointercancel', onUp)
            }
            target.addEventListener('pointermove', onMove)
            target.addEventListener('pointerup', onUp)
            target.addEventListener('pointercancel', onUp)
          }}
        />
        <div className="panel-heading">
          <div><h2>Collections</h2></div>
          <div className="panel-heading-actions">
            <button
              type="button"
              className="button button-small button-secondary"
              aria-pressed={importing}
              onClick={() => setImporting(true)}
            >
              Import
            </button>
            <button type="button" className="button button-small" onClick={addCollection}>+ New</button>
          </div>
        </div>
        <div className="history-search collection-search-bar">
          <input
            aria-label="Filter collections and requests"
            placeholder="Filter requests…"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
          />
          {collapsibleIds.length > 0 && (
            <button
              type="button"
              className="button button-small button-secondary tree-collapse-all"
              aria-label={allCollapsed ? 'Expand all collections' : 'Collapse all collections'}
              title={allCollapsed ? 'Expand all' : 'Collapse all'}
              onClick={toggleAllContainers}
            >
              <CollapseAllIcon collapsed={allCollapsed} />
            </button>
          )}
        </div>
        <div className="collection-tree">
          {collections.length === 0 ? (
            <div className="empty-state compact">
              <strong>No collections yet</strong>
              <p>Create a collection or import a Postman or OpenAPI file.</p>
            </div>
          ) : visibleCollections.length === 0 ? (
            <div className="empty-state compact">
              <strong>No matches</strong>
              <p>Try a different request name, HTTP method, or URL.</p>
            </div>
          ) : visibleCollections.map((collection) => {
            const nameMatches = !filterTerm || collection.name.toLowerCase().includes(filterTerm)
            const visibleRequests = nameMatches
              ? collection.requests
              : collection.requests.filter((request) => requestMatches(request, filterTerm))
            const hasChildren = collection.requests.length > 0 || collection.folders.length > 0
            const isExpanded = Boolean(filterTerm) || !collapsedIds[collection.id]
            const totalRequests = countContainerRequests(collection)
            const isSelected = !importing && selection?.id === collection.id
            const colMenuOpen = activeMenu?.kind === 'collection' && activeMenu.id === collection.id
            const colDropKey = `container:${collection.id}`

            return (
              <div className="collection-group" key={collection.id}>
                <div
                  className={`tree-branch collection-branch ${isSelected ? 'selected' : ''} ${colMenuOpen ? 'is-menu-open' : ''} ${dropTargetKey === colDropKey ? 'is-drop-target' : ''}`}
                  onDragOver={(event) => {
                    if (!draggedRequestId) return
                    event.preventDefault()
                    event.dataTransfer.dropEffect = 'move'
                    setDropTargetKey(colDropKey)
                  }}
                  onDragLeave={() => {
                    if (dropTargetKey === colDropKey) setDropTargetKey(null)
                  }}
                  onDrop={(event) => {
                    event.preventDefault()
                    handleDropOnContainer(collection.id)
                  }}
                >
                  {hasChildren ? (
                    <button
                      type="button"
                      className="tree-toggle"
                      aria-expanded={isExpanded}
                      aria-label={`${isExpanded ? 'Collapse' : 'Expand'} ${collection.name}`}
                      onClick={() => toggleExpanded(collection.id)}
                    >
                      <TreeChevron expanded={isExpanded} />
                    </button>
                  ) : (
                    <span className="tree-toggle-spacer" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    className={`tree-row collection-row ${isSelected ? 'selected' : ''}`}
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => {
                      setImporting(false)
                      setSelection({ type: 'collection', id: collection.id })
                    }}
                    onDoubleClick={() => { if (hasChildren) toggleExpanded(collection.id) }}
                  >
                    <span className="tree-icon"><CollectionIcon /></span>
                    <span className="tree-label">{collection.name}</span>
                    {totalRequests > 0 && <span className="tree-count">{totalRequests}</span>}
                  </button>
                  <button
                    type="button"
                    className={`tree-menu-trigger ${colMenuOpen ? 'is-open' : ''}`}
                    aria-label={`Collection actions for ${collection.name}`}
                    aria-haspopup="menu"
                    aria-expanded={colMenuOpen}
                    onClick={(event) => {
                      event.stopPropagation()
                      openTreeMenu('collection', collection.id, event.currentTarget)
                    }}
                  >
                    <MoreDotsIcon />
                  </button>
                </div>
                {isExpanded && visibleRequests.map((request) => {
                  const reqSelected = !importing && selection?.id === request.id
                  const reqMenuOpen = activeMenu?.kind === 'request' && activeMenu.id === request.id
                  const reqDropKey = `request:${request.id}`
                  return (
                    <div
                      className={`tree-request-wrap ${reqSelected ? 'selected' : ''} ${reqMenuOpen ? 'is-menu-open' : ''} ${dropTargetKey === reqDropKey ? 'is-drop-before' : ''}`}
                      key={request.id}
                      draggable
                      onDragStart={(event) => {
                        event.dataTransfer.effectAllowed = 'move'
                        event.dataTransfer.setData('text/plain', request.id)
                        setDraggedRequestId(request.id)
                      }}
                      onDragEnd={() => {
                        setDraggedRequestId(null)
                        setDropTargetKey(null)
                      }}
                      onDragOver={(event) => {
                        if (!draggedRequestId || draggedRequestId === request.id) return
                        event.preventDefault()
                        event.dataTransfer.dropEffect = 'move'
                        setDropTargetKey(reqDropKey)
                      }}
                      onDragLeave={() => {
                        if (dropTargetKey === reqDropKey) setDropTargetKey(null)
                      }}
                      onDrop={(event) => {
                        event.preventDefault()
                        handleDropBeforeRequest(request.id)
                      }}
                    >
                      <button
                        type="button"
                        className={`tree-row request-row ${reqSelected ? 'selected' : ''}`}
                        aria-current={reqSelected ? 'true' : undefined}
                        style={{ paddingLeft: 28 }}
                        onClick={() => openRequestInTab(request.id)}
                      >
                        <span className={`method-badge method-${request.method.toLowerCase()}`}>{request.method}</span>
                        <span className="tree-label">{request.name}</span>
                      </button>
                      <button
                        type="button"
                        className={`tree-menu-trigger ${reqMenuOpen ? 'is-open' : ''}`}
                        aria-label={`Request actions for ${request.name}`}
                        aria-haspopup="menu"
                        aria-expanded={reqMenuOpen}
                        onClick={(event) => {
                          event.stopPropagation()
                          openTreeMenu('request', request.id, event.currentTarget)
                        }}
                      >
                        <MoreDotsIcon />
                      </button>
                    </div>
                  )
                })}
                {isExpanded && collection.folders.map((folder) => (
                  <FolderTree
                    folder={folder}
                    depth={1}
                    selection={importing ? null : selection}
                    filterTerm={nameMatches ? '' : filterTerm}
                    collapsedIds={collapsedIds}
                    activeMenuId={activeMenu?.id ?? null}
                    draggedRequestId={draggedRequestId}
                    dropTargetKey={dropTargetKey}
                    onToggle={toggleExpanded}
                    onSelect={selectItem}
                    onOpenMenu={(kind, id, btn) => openTreeMenu(kind, id, btn)}
                    onDragStartRequest={(id) => setDraggedRequestId(id)}
                    onDragEndRequest={() => { setDraggedRequestId(null); setDropTargetKey(null) }}
                    onDragHoverTarget={(key) => setDropTargetKey(key)}
                    onDropOnContainer={handleDropOnContainer}
                    onDropBeforeRequest={handleDropBeforeRequest}
                    key={folder.id}
                  />
                ))}
              </div>
            )
          })}
        </div>
      </section>

      <section className={`editor-panel ${!importing && selectedRequest ? 'editor-panel-workbench' : ''}`}>
        {openRequests.length > 0 && !importing && (
          <div className="workbench-tabbar" role="tablist" aria-label="Open request tabs">
            <div
              className="workbench-tabs-scroll"
              onWheel={(event) => {
                const el = event.currentTarget
                if (el.scrollWidth <= el.clientWidth) return
                if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                  event.preventDefault()
                  el.scrollLeft += event.deltaY
                }
              }}
            >
              {openRequests.map((tabReq) => {
                const isActive = selection?.type === 'request' && selection.id === tabReq.id
                const isDirty = Boolean(dirtyRequestIds?.has(tabReq.id))
                const isDropTarget = dropTabId === tabReq.id && draggedTabId !== tabReq.id
                return (
                  <div
                    className={`workbench-tab ${isActive ? 'active' : ''} ${isDropTarget ? 'is-drop-target' : ''}`}
                    key={tabReq.id}
                    draggable
                    onDragStart={(event) => {
                      setDraggedTabId(tabReq.id)
                      event.dataTransfer.effectAllowed = 'move'
                      event.dataTransfer.setData('text/plain', tabReq.id)
                    }}
                    onDragOver={(event) => {
                      if (!draggedTabId || draggedTabId === tabReq.id) return
                      event.preventDefault()
                      event.dataTransfer.dropEffect = 'move'
                      setDropTabId(tabReq.id)
                    }}
                    onDragLeave={() => {
                      if (dropTabId === tabReq.id) setDropTabId(null)
                    }}
                    onDrop={(event) => {
                      event.preventDefault()
                      const sourceId = draggedTabId || event.dataTransfer.getData('text/plain')
                      setDraggedTabId(null)
                      setDropTabId(null)
                      if (sourceId) reorderTabs(sourceId, tabReq.id)
                    }}
                    onDragEnd={() => {
                      setDraggedTabId(null)
                      setDropTabId(null)
                    }}
                    onMouseDown={(event) => {
                      if (event.button === 1) {
                        event.preventDefault()
                      }
                    }}
                    onAuxClick={(event) => {
                      if (event.button === 1) {
                        event.preventDefault()
                        closeRequestTab(tabReq.id)
                      }
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className="workbench-tab-trigger"
                      title={`${tabReq.method} ${tabReq.url || tabReq.name}${isDirty ? ' (unsaved)' : ''} · Middle-click to close · Drag to reorder`}
                      onClick={() => openRequestInTab(tabReq.id)}
                    >
                      <span className={`method-badge method-${tabReq.method.toLowerCase()}`}>{tabReq.method}</span>
                      <span className="workbench-tab-name">{tabReq.name || 'Untitled'}</span>
                      {isDirty && <span className="workbench-tab-dirty" aria-label="Unsaved changes" title="Unsaved changes" />}
                    </button>
                    <button
                      type="button"
                      className="workbench-tab-close"
                      aria-label={`Close ${tabReq.name}`}
                      title="Close tab (Ctrl+W)"
                      onClick={() => closeRequestTab(tabReq.id)}
                    >
                      ×
                    </button>
                  </div>
                )
              })}
              <button
                type="button"
                className="workbench-tab-add"
                aria-label="New request tab"
                title="New request tab"
                onClick={addQuickRequestTab}
              >
                +
              </button>
            </div>
            {openRequests.length > 1 && (
              <button
                type="button"
                className="workbench-tabs-clear"
                title="Close all tabs except current"
                onClick={() => {
                  if (selectedRequest) {
                    setOpenRequestIds([selectedRequest.id])
                  } else {
                    setOpenRequestIds([])
                  }
                }}
              >
                Close others
              </button>
            )}
          </div>
        )}
        {importing ? (
          <ImportCollectionPanel
            defaultTimeoutMs={requestTimeoutMs}
            onImport={handleImported}
            onClose={() => setImporting(false)}
          />
        ) : !selection || (!selectedCollection && !selectedFolder && !selectedRequest) ? (
          <div className="empty-state">
            <h2>Select a workspace item</h2>
            <p>Choose a collection, folder, or request to edit its details and send HTTP calls.</p>
            <div className="button-row">
              {collections.length === 0 && (
                <button type="button" className="button" onClick={addCollection}>New collection</button>
              )}
              <button type="button" className="button button-secondary" onClick={() => setImporting(true)}>
                Import collection
              </button>
            </div>
          </div>
        ) : selectedRequest ? (
          <RequestEditor
            key={selectedRequest.id}
            request={selectedRequest}
            collections={collections}
            environment={activeEnvironment}
            isActive={isActive}
            onChange={(mutator) => {
              onMarkRequestDirty?.(selectedRequest.id)
              onChange((draft) => {
                const item = findRequest(draft, selectedRequest.id)
                if (item) mutator(item)
              })
            }}
            onSend={onSend}
            onCancel={onCancel}
            onUpdateVariable={onUpdateVariable}
            onNotify={onNotify}
            onDuplicate={duplicateSelectedRequest}
            onDelete={() => askDeleteRequest(selectedRequest.id)}
          />
        ) : (
          <div className="editor-content">
            {selectedCollection && (
              <>
                <div className="editor-heading">
                  <div><h2>{selectedCollection.name}</h2></div>
                  <div className="button-row">
                    {onOpenMockServer && (
                      <button
                        type="button"
                        className="button button-secondary"
                        title="Start a local HTTP mock server for this collection"
                        onClick={() => onOpenMockServer(selectedCollection.id)}
                      >
                        Mock Server
                      </button>
                    )}
                    <button
                      type="button"
                      className="button button-secondary"
                      aria-pressed={importingCurl}
                      onClick={() => {
                        setImportingCurl((current) => !current)
                        setCurlError(null)
                      }}
                    >
                      Import cURL
                    </button>
                    <button type="button" className="button button-secondary" onClick={addFolder}>Add folder</button>
                    <button type="button" className="button" onClick={addRequest}>Add request</button>
                  </div>
                </div>
                {importingCurl && (
                  <div className="curl-inline-panel">
                    <label className="field">
                      <span>Paste cURL command</span>
                      <textarea
                        className="import-textarea"
                        aria-label="Paste cURL command"
                        rows={5}
                        spellCheck={false}
                        placeholder={'curl -X POST https://api.example.com/users -H "Content-Type: application/json" -d \'{"name":"Ada"}\''}
                        value={curlInput}
                        onChange={(event) => {
                          setCurlInput(event.target.value)
                          setCurlError(null)
                        }}
                      />
                    </label>
                    {curlError && <div className="import-error" role="alert">Error: {curlError}</div>}
                    <div className="button-row">
                      <button type="button" className="button button-small" disabled={!curlInput.trim()} onClick={importCurlIntoContainer}>
                        Create request from cURL
                      </button>
                      <button type="button" className="button button-small button-secondary" onClick={() => { setImportingCurl(false); setCurlError(null) }}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                <div className="form-grid">
                  <label className="field"><span>Name</span><input value={selectedCollection.name} onChange={(event) => {
                    const value = event.target.value
                    onChange((draft) => {
                      const item = draft.find((entry) => entry.id === selectedCollection.id)
                      if (item) item.name = value
                    })
                  }} /></label>
                  <label className="field"><span>Description</span><textarea rows={3} value={selectedCollection.description ?? ''} onChange={(event) => {
                    const value = event.target.value
                    onChange((draft) => {
                      const item = draft.find((entry) => entry.id === selectedCollection.id)
                      if (item) item.description = value
                    })
                  }} /></label>
                </div>
                <ContainerInheritanceEditor
                  auth={selectedCollection.auth}
                  headers={selectedCollection.headers}
                  environment={activeEnvironment}
                  onUpdateVariable={onUpdateVariable}
                  onChangeAuth={(nextAuth) => onChange((draft) => {
                    const item = draft.find((entry) => entry.id === selectedCollection.id)
                    if (item) item.auth = nextAuth
                  })}
                  onChangeHeaders={(nextHeaders) => onChange((draft) => {
                    const item = draft.find((entry) => entry.id === selectedCollection.id)
                    if (item) item.headers = nextHeaders
                  })}
                />
                <div className="danger-zone"><div><strong>Delete collection</strong><p>Remove all folders and requests inside it.</p></div><button type="button" className="button button-danger" onClick={() => askDeleteCollection(selectedCollection.id)}>Delete</button></div>
              </>
            )}

            {selectedFolder && (
              <>
                <div className="editor-heading">
                  <div><h2>{selectedFolder.name}</h2></div>
                  <div className="button-row">
                    <button
                      type="button"
                      className="button button-secondary"
                      aria-pressed={importingCurl}
                      onClick={() => {
                        setImportingCurl((current) => !current)
                        setCurlError(null)
                      }}
                    >
                      Import cURL
                    </button>
                    <button type="button" className="button button-secondary" onClick={addFolder}>Add subfolder</button>
                    <button type="button" className="button" onClick={addRequest}>Add request</button>
                  </div>
                </div>
                {importingCurl && (
                  <div className="curl-inline-panel">
                    <label className="field">
                      <span>Paste cURL command</span>
                      <textarea
                        className="import-textarea"
                        aria-label="Paste cURL command"
                        rows={5}
                        spellCheck={false}
                        placeholder={'curl -X POST https://api.example.com/users -H "Content-Type: application/json" -d \'{"name":"Ada"}\''}
                        value={curlInput}
                        onChange={(event) => {
                          setCurlInput(event.target.value)
                          setCurlError(null)
                        }}
                      />
                    </label>
                    {curlError && <div className="import-error" role="alert">Error: {curlError}</div>}
                    <div className="button-row">
                      <button type="button" className="button button-small" disabled={!curlInput.trim()} onClick={importCurlIntoContainer}>
                        Create request from cURL
                      </button>
                      <button type="button" className="button button-small button-secondary" onClick={() => { setImportingCurl(false); setCurlError(null) }}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
                <label className="field"><span>Name</span><input value={selectedFolder.name} onChange={(event) => {
                  const value = event.target.value
                  onChange((draft) => {
                    const item = findFolder(draft, selectedFolder.id)
                    if (item) item.name = value
                  })
                }} /></label>
                <ContainerInheritanceEditor
                  auth={selectedFolder.auth}
                  headers={selectedFolder.headers}
                  environment={activeEnvironment}
                  onUpdateVariable={onUpdateVariable}
                  onChangeAuth={(nextAuth) => onChange((draft) => {
                    const item = findFolder(draft, selectedFolder.id)
                    if (item) item.auth = nextAuth
                  })}
                  onChangeHeaders={(nextHeaders) => onChange((draft) => {
                    const item = findFolder(draft, selectedFolder.id)
                    if (item) item.headers = nextHeaders
                  })}
                />
                <div className="danger-zone"><div><strong>Delete folder</strong><p>Remove its nested folders and requests.</p></div><button type="button" className="button button-danger" onClick={() => askDeleteFolder(selectedFolder.id)}>Delete</button></div>
              </>
            )}
          </div>
        )}
      </section>

      {activeMenu && typeof document !== 'undefined' && createPortal(
        (() => {
          const menuWidth = 188
          const estimatedHeight = activeMenu.kind === 'collection' ? 248 : activeMenu.kind === 'folder' ? 168 : 96
          const left = Math.max(8, Math.min(activeMenu.rect.right - menuWidth, window.innerWidth - menuWidth - 8))
          const openUp = activeMenu.rect.bottom + estimatedHeight > window.innerHeight - 12 && activeMenu.rect.top > estimatedHeight
          const top = openUp ? activeMenu.rect.top - 4 : activeMenu.rect.bottom + 4

          const closeAnd = (fn: () => void) => () => {
            setActiveMenu(null)
            fn()
          }

          return (
            <div
              className={`tree-context-menu ${openUp ? 'is-above' : ''}`}
              role="menu"
              style={{ left, top, width: menuWidth }}
              onClick={(event) => event.stopPropagation()}
            >
              {activeMenu.kind === 'collection' && (
                <>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => addRequestTo(activeMenu.id))}>
                    Add request
                  </button>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => addFolderTo(activeMenu.id))}>
                    Add folder
                  </button>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => duplicateCollectionById(activeMenu.id))}>
                    Duplicate
                  </button>
                  <div className="tree-context-divider" role="separator" />
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => exportCollectionAsJson(activeMenu.id))}>
                    Export JSON
                  </button>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => { void exportCollectionAsOpenApi(activeMenu.id) })}>
                    Export OpenAPI
                  </button>
                  <div className="tree-context-divider" role="separator" />
                  <button type="button" role="menuitem" className="tree-context-item is-danger" onClick={closeAnd(() => askDeleteCollection(activeMenu.id))}>
                    Delete
                  </button>
                </>
              )}
              {activeMenu.kind === 'folder' && (
                <>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => addRequestTo(activeMenu.id))}>
                    Add request
                  </button>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => addFolderTo(activeMenu.id))}>
                    Add subfolder
                  </button>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => duplicateFolderById(activeMenu.id))}>
                    Duplicate
                  </button>
                  <div className="tree-context-divider" role="separator" />
                  <button type="button" role="menuitem" className="tree-context-item is-danger" onClick={closeAnd(() => askDeleteFolder(activeMenu.id))}>
                    Delete
                  </button>
                </>
              )}
              {activeMenu.kind === 'request' && (
                <>
                  <button type="button" role="menuitem" className="tree-context-item" onClick={closeAnd(() => duplicateRequestById(activeMenu.id))}>
                    Duplicate
                  </button>
                  <div className="tree-context-divider" role="separator" />
                  <button type="button" role="menuitem" className="tree-context-item is-danger" onClick={closeAnd(() => askDeleteRequest(activeMenu.id))}>
                    Delete
                  </button>
                </>
              )}
            </div>
          )
        })(),
        document.body
      )}

      <ConfirmDeleteModal
        target={pendingDelete}
        onCancel={() => setPendingDelete(null)}
        onConfirm={confirmDelete}
      />
    </div>
  )
}
