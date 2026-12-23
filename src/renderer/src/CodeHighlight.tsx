import { useRef, type ReactNode } from 'react'
import type { Environment } from '../../shared/domain'
import {
  resolveVariableInfo,
  useHoverVariablePopover,
  useVariableAutocomplete,
  VariableAutocompletePopup,
  VariablePopover,
  type UpdateVariableFn
} from './VariablePopover'

function highlight(value: string, environment?: Environment) {
  const tokenPattern = /(\{\{\s*([^{}]+?)\s*\}\}|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\b\d+(?:\.\d+)?\b)/g
  const parts: ReactNode[] = []
  let lastIndex = 0

  for (const match of value.matchAll(tokenPattern)) {
    const index = match.index ?? 0
    if (index > lastIndex) parts.push(value.slice(lastIndex, index))
    const token = match[0]
    if (token.startsWith('{{')) {
      const varName = (match[2] ?? '').trim()
      const info = resolveVariableInfo(varName, environment)
      const resolved = info.status === 'resolved' || info.status === 'secret' || info.status === 'dynamic'
      parts.push(
        <span
          className={`syntax-variable ${resolved ? 'is-resolved' : 'is-unresolved'}`}
          data-var-name={varName}
          key={`${index}-${token}`}
        >
          {token}
        </span>
      )
    } else {
      const className = token.startsWith('"') ? 'syntax-string' : 'syntax-literal'
      parts.push(<span className={className} key={`${index}-${token}`}>{token}</span>)
    }
    lastIndex = index + token.length
  }

  if (lastIndex < value.length) parts.push(value.slice(lastIndex))
  return parts
}

export function HighlightedCode({
  value,
  className = '',
  environment
}: {
  value: string
  className?: string
  environment?: Environment
}) {
  return <pre className={`highlighted-code ${className}`}>{highlight(value, environment)}</pre>
}

export function HighlightedTextarea({
  value,
  onChange,
  placeholder,
  className = '',
  rows = 12,
  ariaLabel,
  environment,
  onUpdateVariable
}: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  className?: string
  rows?: number
  ariaLabel: string
  environment?: Environment
  onUpdateVariable?: UpdateVariableFn
}) {
  const previewRef = useRef<HTMLPreElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const popover = useHoverVariablePopover()
  const autocomplete = useVariableAutocomplete({
    value,
    environment,
    onChange,
    getElement: () => textareaRef.current
  })

  return (
    <div className="syntax-editor">
      <pre ref={previewRef} className={`syntax-preview ${className}`} aria-hidden="true">
        {value ? highlight(value, environment) : <span className="syntax-placeholder">{placeholder}</span>}
      </pre>
      <textarea
        ref={textareaRef}
        className={`syntax-input ${className}`}
        aria-label={ariaLabel}
        rows={rows}
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onBlur={() => autocomplete.close()}
        onKeyDown={(event) => {
          autocomplete.handleKeyDown(event)
        }}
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
            previewRef.current.scrollTop = event.currentTarget.scrollTop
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
