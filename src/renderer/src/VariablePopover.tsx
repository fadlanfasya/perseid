import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { Environment } from '../../shared/domain'
import {
  DYNAMIC_VARIABLES,
  getDynamicVariableDefinition,
  resolveDynamicVariable
} from '../../shared/dynamic-variables'

export type UpdateVariableFn = (key: string, value: string, options?: { secret?: boolean }) => void

export interface VariableLookup {
  key: string
  status: 'resolved' | 'secret' | 'disabled' | 'unresolved' | 'dynamic'
  value: string
  description?: string
  environmentName?: string
}

export function resolveVariableInfo(key: string, environment?: Environment): VariableLookup {
  const trimmed = key.trim()
  const envMatch = environment?.variables.find((entry) => entry.key.trim() === trimmed)
  if (envMatch) {
    if (!envMatch.enabled) {
      return {
        key: trimmed,
        status: 'disabled',
        value: envMatch.secret ? '' : envMatch.value,
        environmentName: environment?.name
      }
    }
    if (envMatch.secret) {
      return {
        key: trimmed,
        status: envMatch.hasValue || envMatch.value ? 'secret' : 'unresolved',
        value: '',
        environmentName: environment?.name
      }
    }
    return {
      key: trimmed,
      status: 'resolved',
      value: envMatch.value,
      environmentName: environment?.name
    }
  }

  const dynamicDef = getDynamicVariableDefinition(trimmed)
  if (dynamicDef) {
    return {
      key: trimmed,
      status: 'dynamic',
      value: resolveDynamicVariable(trimmed) ?? dynamicDef.example,
      description: dynamicDef.description,
      environmentName: 'Built-in dynamic'
    }
  }

  return { key: trimmed, status: 'unresolved', value: '', environmentName: environment?.name }
}

interface ActivePopover {
  key: string
  rect: { left: number; top: number; bottom: number; width: number }
}

export function VariablePopover({
  anchor,
  environment,
  onUpdateVariable,
  onMouseEnter,
  onMouseLeave,
  onFocusChange,
  onClose
}: {
  anchor: ActivePopover | null
  environment?: Environment
  onUpdateVariable?: UpdateVariableFn
  onMouseEnter?: () => void
  onMouseLeave?: () => void
  onFocusChange?: (focused: boolean) => void
  onClose?: () => void
}) {
  const info = anchor ? resolveVariableInfo(anchor.key, environment) : null
  const [draft, setDraft] = useState('')
  const [asSecret, setAsSecret] = useState(false)
  const [copied, setCopied] = useState(false)
  const [savedFeedback, setSavedFeedback] = useState(false)
  const popoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!info) return
    setDraft(info.status === 'resolved' || info.status === 'disabled' ? info.value : '')
    setAsSecret(info.status === 'secret')
    setCopied(false)
    setSavedFeedback(false)
  }, [anchor?.key, info?.status, info?.value])

  if (!anchor || !info || typeof document === 'undefined') return null

  const popoverWidth = 320
  const margin = 12
  const viewportWidth = window.innerWidth
  const viewportHeight = window.innerHeight
  const left = Math.min(Math.max(margin, anchor.rect.left), Math.max(margin, viewportWidth - popoverWidth - margin))
  const placeAbove = anchor.rect.bottom + 210 > viewportHeight && anchor.rect.top > 220
  const top = placeAbove ? anchor.rect.top - 8 : anchor.rect.bottom + 8

  function copyValue() {
    if (!info || (info.status !== 'resolved' && info.status !== 'dynamic') || !info.value || !navigator.clipboard) return
    void navigator.clipboard.writeText(info.value).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    })
  }

  function applyUpdate() {
    if (!info || !onUpdateVariable) return
    if (info.status === 'secret' && !draft) return
    onUpdateVariable(info.key, draft, info.status === 'unresolved' ? { secret: asSecret } : undefined)
    setSavedFeedback(true)
    window.setTimeout(() => setSavedFeedback(false), 1200)
  }

  return createPortal(
    <div
      ref={popoverRef}
      className={`variable-popover ${placeAbove ? 'is-above' : ''}`}
      role="dialog"
      aria-label={`Variable ${info.key}`}
      style={{ left: `${left}px`, top: `${top}px` }}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onFocusCapture={() => onFocusChange?.(true)}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget as Node | null
        if (!popoverRef.current?.contains(nextTarget)) {
          onFocusChange?.(false)
        }
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          onFocusChange?.(false)
          onClose?.()
        }
      }}
    >
      <div className="variable-popover-head">
        <code className="variable-popover-key">{`{{${info.key}}}`}</code>
        <span className={`variable-status-tag status-${info.status === 'dynamic' ? 'resolved' : info.status}`}>
          {info.status === 'dynamic'
            ? 'Dynamic'
            : info.status === 'resolved'
              ? 'Resolved'
              : info.status === 'secret'
                ? 'Secret'
                : info.status === 'disabled'
                  ? 'Disabled'
                  : 'Unresolved'}
        </span>
      </div>

      <dl className="variable-popover-grid">
        <div>
          <dt>Scope</dt>
          <dd>{info.environmentName ?? 'Default (will be created)'}</dd>
        </div>
        <div>
          <dt>{info.status === 'dynamic' ? 'Generated on send' : 'Current value'}</dt>
          <dd className="variable-popover-value">
            {info.status === 'dynamic' ? (
              <div>
                <code>{info.value}</code>
                {info.description && <div className="variable-popover-muted">{info.description}</div>}
              </div>
            ) : onUpdateVariable ? (
              <div className="variable-popover-edit">
                <input
                  type={info.status === 'secret' || (info.status === 'unresolved' && asSecret) ? 'password' : 'text'}
                  aria-label={`Current value for ${info.key}`}
                  placeholder={
                    info.status === 'secret'
                      ? '•••••••• (enter to replace)'
                      : info.status === 'unresolved'
                        ? 'Enter value to create variable…'
                        : 'Empty string'
                  }
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value)
                    setSavedFeedback(false)
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      applyUpdate()
                    }
                  }}
                />
                {info.status === 'unresolved' && (
                  <label className="variable-popover-secret-toggle">
                    <input
                      type="checkbox"
                      checked={asSecret}
                      onChange={(event) => setAsSecret(event.target.checked)}
                    />
                    <span>Store as encrypted secret</span>
                  </label>
                )}
              </div>
            ) : info.status === 'resolved' ? (
              info.value ? <code>{info.value}</code> : <span className="variable-popover-muted">Empty string</span>
            ) : info.status === 'secret' ? (
              <span>•••••••• (encrypted in OS storage)</span>
            ) : info.status === 'disabled' ? (
              <span className="variable-popover-muted">Variable is disabled in this environment</span>
            ) : (
              <span className="variable-popover-muted">
                {info.environmentName
                  ? `Not defined in "${info.environmentName}"`
                  : 'Select or create an environment to resolve'}
              </span>
            )}
          </dd>
        </div>
      </dl>

      <div className="variable-popover-footer">
        {(info.status === 'resolved' || info.status === 'dynamic') && info.value && (
          <button type="button" className="button button-small button-secondary" onClick={copyValue}>
            {copied ? 'Copied' : 'Copy'}
          </button>
        )}
        {onUpdateVariable && info.status !== 'dynamic' && (
          <button
            type="button"
            className="button button-small"
            disabled={info.status === 'secret' && !draft}
            onClick={applyUpdate}
          >
            {savedFeedback ? 'Updated' : info.status === 'unresolved' ? 'Add variable' : 'Update'}
          </button>
        )}
      </div>
    </div>,
    document.body
  )
}

export function useHoverVariablePopover() {
  const [anchor, setAnchor] = useState<ActivePopover | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const focusedRef = useRef(false)
  const hoveringPopoverRef = useRef(false)

  function cancelClose() {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  function scheduleClose() {
    if (focusedRef.current || hoveringPopoverRef.current) return
    cancelClose()
    closeTimerRef.current = window.setTimeout(() => {
      if (focusedRef.current || hoveringPopoverRef.current) return
      setAnchor(null)
      closeTimerRef.current = null
    }, 180)
  }

  function closeNow() {
    cancelClose()
    focusedRef.current = false
    hoveringPopoverRef.current = false
    setAnchor(null)
  }

  function onPopoverMouseEnter() {
    hoveringPopoverRef.current = true
    cancelClose()
  }

  function onPopoverMouseLeave() {
    hoveringPopoverRef.current = false
    scheduleClose()
  }

  function onPopoverFocusChange(focused: boolean) {
    focusedRef.current = focused
    if (focused) cancelClose()
    else scheduleClose()
  }

  function showAt(key: string, rect: DOMRect) {
    if (focusedRef.current) return
    cancelClose()
    setAnchor({
      key,
      rect: { left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width }
    })
  }

  function inspectContainer(container: HTMLElement | null, clientX: number, clientY: number) {
    if (!container || focusedRef.current) return
    const nodes = container.querySelectorAll<HTMLElement>('[data-var-name]')
    for (const node of nodes) {
      const rect = node.getBoundingClientRect()
      if (clientX >= rect.left - 2 && clientX <= rect.right + 2 && clientY >= rect.top - 2 && clientY <= rect.bottom + 2) {
        const key = node.dataset.varName
        if (key) {
          showAt(key, rect)
          return
        }
      }
    }
    scheduleClose()
  }

  useEffect(() => () => cancelClose(), [])

  return {
    anchor,
    showAt,
    scheduleClose,
    closeNow,
    onPopoverMouseEnter,
    onPopoverMouseLeave,
    onPopoverFocusChange,
    inspectContainer
  }
}

export function highlightVariablesOnly(value: string, environment?: Environment): ReactNode[] {
  const pattern = /(\{\{\s*([^{}]+?)\s*\}\})/g
  const parts: ReactNode[] = []
  let lastIndex = 0

  for (const match of value.matchAll(pattern)) {
    const index = match.index ?? 0
    if (index > lastIndex) parts.push(value.slice(lastIndex, index))
    const rawToken = match[1]
    const varName = match[2].trim()
    const info = resolveVariableInfo(varName, environment)
    const resolved = info.status === 'resolved' || info.status === 'secret' || info.status === 'dynamic'
    parts.push(
      <span
        className={`syntax-variable ${resolved ? 'is-resolved' : 'is-unresolved'}`}
        data-var-name={varName}
        key={`${index}-${rawToken}`}
      >
        {rawToken}
      </span>
    )
    lastIndex = index + rawToken.length
  }

  if (lastIndex < value.length) parts.push(value.slice(lastIndex))
  return parts
}

export interface VariableTriggerMatch {
  start: number
  end: number
  query: string
}

export function findVariableTrigger(text: string, caret: number, forceOpen = false): VariableTriggerMatch | null {
  const safeCaret = Math.max(0, Math.min(caret, text.length))
  const before = text.slice(0, safeCaret)
  const match = /\{\{\s*(\$?[A-Za-z0-9_.-]*)$/.exec(before)
  if (match && match.index !== undefined) {
    return {
      start: match.index,
      end: safeCaret,
      query: match[1] ?? ''
    }
  }
  if (forceOpen) {
    return {
      start: safeCaret,
      end: safeCaret,
      query: ''
    }
  }
  return null
}

export function applyVariableCompletion(
  text: string,
  trigger: VariableTriggerMatch,
  varName: string
): { nextValue: string; nextCaret: number } {
  const after = text.slice(trigger.end)
  const trailingCloseMatch = /^\s*\}\}/.exec(after)
  const skipTrailing = trailingCloseMatch ? trailingCloseMatch[0].length : 0
  const inserted = `{{${varName}}}`
  const nextValue = `${text.slice(0, trigger.start)}${inserted}${after.slice(skipTrailing)}`
  return {
    nextValue,
    nextCaret: trigger.start + inserted.length
  }
}

export function useVariableAutocomplete({
  value,
  environment,
  onChange,
  getElement
}: {
  value: string
  environment?: Environment
  onChange: (nextValue: string) => void
  getElement: () => HTMLInputElement | HTMLTextAreaElement | null
}) {
  const [trigger, setTrigger] = useState<VariableTriggerMatch | null>(null)
  const [activeIndex, setActiveIndex] = useState(0)
  const [anchorRect, setAnchorRect] = useState<{ left: number; top: number; bottom: number; width: number } | null>(null)

  const enabledVariables = useMemo(() => {
    const envVars = (environment?.variables ?? []).filter((entry) => entry.enabled && entry.key.trim())
    const dynamicEntries: Environment['variables'] = DYNAMIC_VARIABLES.map((def) => ({
      id: `dynamic:${def.name}`,
      key: def.name,
      value: def.description,
      enabled: true,
      secret: false
    }))
    return [...envVars, ...dynamicEntries]
  }, [environment])

  const suggestions = useMemo(() => {
    if (!trigger) return []
    const needle = trigger.query.trim().toLowerCase()
    const matched = needle
      ? enabledVariables.filter((entry) => entry.key.trim().toLowerCase().includes(needle))
      : enabledVariables
    return matched.slice(0, 14)
  }, [trigger, enabledVariables])

  const isOpen = Boolean(trigger) && suggestions.length > 0 && Boolean(anchorRect)

  function syncFromCaret(nextText: string, caret: number | null, forceOpen = false) {
    if (enabledVariables.length === 0 || caret === null) {
      setTrigger(null)
      return
    }
    const found = findVariableTrigger(nextText, caret, forceOpen)
    setTrigger(found)
    setActiveIndex(0)
    if (found) {
      const el = getElement()
      if (el) {
        const rect = el.getBoundingClientRect()
        setAnchorRect({ left: rect.left, top: rect.top, bottom: rect.bottom, width: rect.width })
      }
    }
  }

  function close() {
    setTrigger(null)
  }

  function selectVariable(varName: string) {
    if (!trigger) return
    const { nextValue, nextCaret } = applyVariableCompletion(value, trigger, varName)
    onChange(nextValue)
    setTrigger(null)
    window.requestAnimationFrame(() => {
      const el = getElement()
      if (el) {
        el.focus()
        el.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>): boolean {
    if ((event.ctrlKey || event.metaKey) && event.code === 'Space') {
      event.preventDefault()
      const el = getElement()
      syncFromCaret(value, el?.selectionStart ?? value.length, true)
      return true
    }

    if (!isOpen) return false

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex((idx) => (idx + 1) % suggestions.length)
      return true
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex((idx) => (idx - 1 + suggestions.length) % suggestions.length)
      return true
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      const picked = suggestions[activeIndex] ?? suggestions[0]
      if (picked) {
        event.preventDefault()
        selectVariable(picked.key.trim())
        return true
      }
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return true
    }
    return false
  }

  return {
    isOpen,
    anchorRect,
    suggestions,
    activeIndex,
    setActiveIndex,
    syncFromCaret,
    selectVariable,
    handleKeyDown,
    close
  }
}

export function VariableAutocompletePopup({
  open,
  anchorRect,
  environmentName,
  suggestions,
  activeIndex,
  onHoverIndex,
  onSelect
}: {
  open: boolean
  anchorRect: { left: number; top: number; bottom: number; width: number } | null
  environmentName?: string
  suggestions: Environment['variables']
  activeIndex: number
  onHoverIndex: (index: number) => void
  onSelect: (varName: string) => void
}) {
  if (!open || !anchorRect || suggestions.length === 0 || typeof document === 'undefined') return null

  const popupWidth = Math.max(260, Math.min(360, anchorRect.width))
  const left = Math.max(12, Math.min(anchorRect.left, window.innerWidth - popupWidth - 12))
  const showAbove = anchorRect.bottom + 240 > window.innerHeight && anchorRect.top > 200
  const top = showAbove ? anchorRect.top - 4 : anchorRect.bottom + 4

  return createPortal(
    <div
      className={`variable-autocomplete ${showAbove ? 'is-above' : ''}`}
      style={{ left, top, width: popupWidth }}
      role="listbox"
      aria-label="Variable suggestions"
    >
      <div className="variable-autocomplete-head">
        <span>{environmentName ? `${environmentName} variables` : 'Variables'}</span>
        <kbd className="kbd-chip">Tab / Enter</kbd>
      </div>
      <div className="variable-autocomplete-list">
        {suggestions.map((entry, index) => {
          const key = entry.key.trim()
          const isActive = index === activeIndex
          return (
            <button
              type="button"
              role="option"
              aria-selected={isActive}
              key={entry.id}
              className={`variable-autocomplete-row ${isActive ? 'active' : ''}`}
              onMouseEnter={() => onHoverIndex(index)}
              onMouseDown={(event) => {
                event.preventDefault()
                onSelect(key)
              }}
            >
              <code className="variable-autocomplete-token">{`{{${key}}}`}</code>
              {entry.secret ? (
                <span className="variable-status-tag status-secret">Secret</span>
              ) : (
                <span className="variable-autocomplete-preview">{entry.value || 'Empty'}</span>
              )}
            </button>
          )
        })}
      </div>
    </div>,
    document.body
  )
}

export function VariableInput({
  value,
  onChange,
  onBlur,
  onKeyDown,
  onPaste,
  placeholder,
  ariaLabel,
  type = 'text',
  inputMode,
  inputRef,
  className = '',
  environment,
  onUpdateVariable
}: {
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void
  onPaste?: (event: React.ClipboardEvent<HTMLInputElement>) => void
  placeholder?: string
  ariaLabel: string
  type?: string
  inputMode?: React.HTMLAttributes<HTMLInputElement>['inputMode']
  inputRef?: React.RefObject<HTMLInputElement | null>
  className?: string
  environment?: Environment
  onUpdateVariable?: UpdateVariableFn
}) {
  const localRef = useRef<HTMLInputElement>(null)
  const resolvedRef = inputRef ?? localRef
  const previewRef = useRef<HTMLDivElement>(null)
  const popover = useHoverVariablePopover()
  const autocomplete = useVariableAutocomplete({
    value,
    environment,
    onChange,
    getElement: () => resolvedRef.current
  })
  const rendered = useMemo(() => highlightVariablesOnly(value, environment), [value, environment])

  return (
    <div className={`variable-input-wrap ${className}`}>
      <div ref={previewRef} className="variable-input-preview" aria-hidden="true">
        {value ? rendered : <span className="variable-input-placeholder">{placeholder}</span>}
      </div>
      <input
        ref={resolvedRef}
        type={type}
        inputMode={inputMode}
        aria-label={ariaLabel}
        className="variable-input-native"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onBlur={() => {
          autocomplete.close()
          onBlur?.()
        }}
        onKeyDown={(event) => {
          if (autocomplete.handleKeyDown(event)) return
          onKeyDown?.(event)
        }}
        onPaste={onPaste}
        onChange={(event) => {
          const next = event.target.value
          onChange(next)
          autocomplete.syncFromCaret(next, event.target.selectionStart)
        }}
        onClick={(event) => {
          autocomplete.syncFromCaret(event.currentTarget.value, event.currentTarget.selectionStart)
        }}
        onScroll={(event) => {
          if (previewRef.current) {
            previewRef.current.scrollLeft = event.currentTarget.scrollLeft
          }
        }}
        onMouseMove={(event) => popover.inspectContainer(previewRef.current, event.clientX, event.clientY)}
        onMouseLeave={popover.scheduleClose}
      />
      <VariableAutocompletePopup
        open={autocomplete.isOpen}
        anchorRect={autocomplete.anchorRect}
        environmentName={environment?.name}
        suggestions={autocomplete.suggestions}
        activeIndex={autocomplete.activeIndex}
        onHoverIndex={autocomplete.setActiveIndex}
        onSelect={autocomplete.selectVariable}
      />
      <VariablePopover
        anchor={popover.anchor}
        environment={environment}
        onUpdateVariable={onUpdateVariable}
        onMouseEnter={popover.onPopoverMouseEnter}
        onMouseLeave={popover.onPopoverMouseLeave}
        onFocusChange={popover.onPopoverFocusChange}
        onClose={popover.closeNow}
      />
    </div>
  )
}
