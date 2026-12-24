import { useEffect, useMemo, useRef, useState } from 'react'
import type { Collection, Environment } from '../../shared/domain'
import type { SequenceDefinition } from '../../shared/testing'
import { flattenRequests } from './workspace-utils'

export type PaletteSection = 'collections' | 'environments' | 'history' | 'sequences' | 'reports' | 'docs' | 'streams' | 'mock' | 'grpc' | 'settings'

export interface CommandPaletteItem {
  id: string
  category: 'Request' | 'Sequence' | 'Environment' | 'Navigate' | 'Action'
  label: string
  detail: string
  badge?: string
  badgeClass?: string
  onSelect: () => void
}

interface CommandPaletteProps {
  open: boolean
  collections: Collection[]
  environments: Environment[]
  activeEnvironmentId: string | null
  sequences: SequenceDefinition[]
  theme: 'dark' | 'light'
  onClose: () => void
  onOpenRequest: (requestId: string) => void
  onNavigate: (section: PaletteSection) => void
  onOpenMcpSettings?: () => void
  onSelectEnvironment: (environmentId: string | null) => void
  onToggleTheme: () => void
  onOpenImport: () => void
  onSaveWorkspace: () => void
}

export function CommandPalette({
  open,
  collections,
  environments,
  activeEnvironmentId,
  sequences,
  theme,
  onClose,
  onOpenRequest,
  onNavigate,
  onOpenMcpSettings,
  onSelectEnvironment,
  onToggleTheme,
  onOpenImport,
  onSaveWorkspace
}: CommandPaletteProps) {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (open) {
      setQuery('')
      setActiveIndex(0)
      window.setTimeout(() => inputRef.current?.focus(), 0)
    }
  }, [open])

  const allItems = useMemo<CommandPaletteItem[]>(() => {
    const items: CommandPaletteItem[] = []

    const requests = flattenRequests(collections)
    for (const req of requests) {
      items.push({
        id: `req:${req.id}`,
        category: 'Request',
        label: req.name || 'Untitled request',
        detail: req.url || 'No URL',
        badge: req.method,
        badgeClass: `method-badge method-${req.method.toLowerCase()}`,
        onSelect: () => onOpenRequest(req.id)
      })
    }

    for (const seq of sequences) {
      items.push({
        id: `seq:${seq.id}`,
        category: 'Sequence',
        label: seq.name,
        detail: `${seq.steps.length} ${seq.steps.length === 1 ? 'step' : 'steps'}`,
        onSelect: () => onNavigate('sequences')
      })
    }

    for (const env of environments) {
      const isCurrent = env.id === activeEnvironmentId
      items.push({
        id: `env:${env.id}`,
        category: 'Environment',
        label: `Switch to "${env.name}"`,
        detail: isCurrent ? 'Active environment' : `${env.variables.length} variables`,
        badge: isCurrent ? 'ACTIVE' : undefined,
        onSelect: () => onSelectEnvironment(env.id)
      })
    }

    const navTargets: { id: PaletteSection; label: string; detail: string }[] = [
      { id: 'collections', label: 'Go to Collections', detail: 'Requests, folders, and workbench' },
      { id: 'docs', label: 'Go to API Docs', detail: 'Searchable local endpoint reference' },
      { id: 'streams', label: 'Go to Streams (WS / SSE)', detail: 'Live WebSocket and Server-Sent Events inspector' },
      { id: 'mock', label: 'Go to Local Mock Server', detail: 'Start a local HTTP mock server from any collection' },
      { id: 'grpc', label: 'Go to gRPC Client', detail: 'Server Reflection, .proto schemas, and HTTP/2 unary RPC' },
      { id: 'environments', label: 'Go to Environments', detail: 'Variables and encrypted secrets' },
      { id: 'sequences', label: 'Go to Sequences', detail: 'Chained API test runner' },
      { id: 'reports', label: 'Go to Reports', detail: 'Sequence run results & exports' },
      { id: 'history', label: 'Go to History', detail: 'Recent request responses & replay' },
      { id: 'settings', label: 'Go to Settings', detail: 'Timeouts, network, cookies, and MCP server' }
    ]
    for (const target of navTargets) {
      items.push({
        id: `nav:${target.id}`,
        category: 'Navigate',
        label: target.label,
        detail: target.detail,
        onSelect: () => onNavigate(target.id)
      })
    }

    if (onOpenMcpSettings) {
      items.push({
        id: 'nav:settings-mcp',
        category: 'Navigate',
        label: 'Go to MCP Server Settings',
        detail: 'Stdio config generator, health check, and tool catalog',
        badge: 'MCP',
        onSelect: onOpenMcpSettings
      })
    }

    items.push(
      {
        id: 'act:import',
        category: 'Action',
        label: 'Import Collection or cURL',
        detail: 'Postman, OpenAPI 3.x, Perseid JSON, or cURL',
        onSelect: onOpenImport
      },
      {
        id: 'act:save',
        category: 'Action',
        label: 'Save Workspace',
        detail: 'Persist local changes (Ctrl+S)',
        onSelect: onSaveWorkspace
      },
      {
        id: 'act:theme',
        category: 'Action',
        label: theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode',
        detail: 'Toggle Slate-Cobalt Light / Dark theme',
        onSelect: onToggleTheme
      }
    )

    return items
  }, [
    collections,
    sequences,
    environments,
    activeEnvironmentId,
    theme,
    onOpenRequest,
    onNavigate,
    onOpenMcpSettings,
    onSelectEnvironment,
    onToggleTheme,
    onOpenImport,
    onSaveWorkspace
  ])

  const filtered = useMemo(() => {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (terms.length === 0) return allItems.slice(0, 24)
    return allItems
      .filter((item) => {
        const haystack = `${item.category} ${item.badge ?? ''} ${item.label} ${item.detail}`.toLowerCase()
        return terms.every((term) => haystack.includes(term))
      })
      .slice(0, 30)
  }, [allItems, query])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  if (!open) return null

  function runItem(item: CommandPaletteItem) {
    onClose()
    item.onSelect()
  }

  return (
    <div
      className="command-palette-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          } else if (event.key === 'ArrowDown') {
            event.preventDefault()
            setActiveIndex((idx) => (filtered.length > 0 ? (idx + 1) % filtered.length : 0))
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            setActiveIndex((idx) => (filtered.length > 0 ? (idx - 1 + filtered.length) % filtered.length : 0))
          } else if (event.key === 'Enter' && filtered[activeIndex]) {
            event.preventDefault()
            runItem(filtered[activeIndex])
          }
        }}
      >
        <div className="command-palette-input-row">
          <input
            ref={inputRef}
            aria-label="Search requests, environments, and commands"
            placeholder="Jump to request, switch environment, or run command…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <kbd className="kbd-chip">Esc</kbd>
        </div>

        <div className="command-palette-list" role="listbox">
          {filtered.length === 0 ? (
            <div className="empty-state compact">
              <strong>No matches</strong>
              <p>Try searching by HTTP method, endpoint URL, environment, or command.</p>
            </div>
          ) : filtered.map((item, idx) => (
            <button
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              key={item.id}
              className={`command-palette-row ${idx === activeIndex ? 'active' : ''}`}
              onMouseEnter={() => setActiveIndex(idx)}
              onClick={() => runItem(item)}
            >
              <div className="command-palette-row-main">
                {item.badge ? (
                  <span className={item.badgeClass ?? 'active-badge'}>{item.badge}</span>
                ) : (
                  <span className="command-palette-category">{item.category}</span>
                )}
                <strong>{item.label}</strong>
              </div>
              <span className="command-palette-detail">{item.detail}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
