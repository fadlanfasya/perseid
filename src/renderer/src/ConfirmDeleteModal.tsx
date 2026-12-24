import { useEffect, useRef } from 'react'

export interface DeleteConfirmationTarget {
  kind: 'collection' | 'folder' | 'request' | 'sequence'
  id: string
  name: string
  detail: string
}

interface ConfirmDeleteModalProps {
  target: DeleteConfirmationTarget | null
  onCancel: () => void
  onConfirm: (target: DeleteConfirmationTarget) => void
}

export function ConfirmDeleteModal({ target, onCancel, onConfirm }: ConfirmDeleteModalProps) {
  const cancelRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!target) return
    cancelRef.current?.focus()
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [target, onCancel])

  if (!target) return null

  const kindLabel =
    target.kind === 'collection'
      ? 'Delete collection'
      : target.kind === 'folder'
        ? 'Delete folder'
        : target.kind === 'sequence'
          ? 'Delete sequence'
          : 'Delete request'

  return (
    <div
      className="sequence-prompt-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <div
        className="confirm-delete-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-delete-title"
        aria-describedby="confirm-delete-desc"
      >
        <div className="confirm-delete-head">
          <h2 id="confirm-delete-title">{kindLabel}</h2>
        </div>

        <div className="confirm-delete-target">
          <strong>{target.name || 'Untitled'}</strong>
        </div>

        <p id="confirm-delete-desc" className="confirm-delete-desc">
          {target.detail}
        </p>

        <div className="sequence-prompt-actions">
          <button
            ref={cancelRef}
            type="button"
            className="button button-small button-secondary"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="button button-small button-danger"
            onClick={() => onConfirm(target)}
          >
            Delete {target.kind}
          </button>
        </div>
      </div>
    </div>
  )
}
