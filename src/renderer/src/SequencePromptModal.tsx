import { useEffect, useState, type FormEvent } from 'react'
import type { FileEncodingMode } from '../../shared/domain'
import type { SequencePromptRequest } from '../../shared/ipc'
import type { StepInputPrompt } from '../../shared/testing'

interface SequencePromptModalProps {
  prompt: SequencePromptRequest
  onSubmit: (values: Record<string, string>, fileModes?: Record<string, FileEncodingMode>) => void
  onCancel: () => void
}

interface SelectedFileMeta {
  fileName: string
  mimeType: string
  sizeBytes: number
  base64Preview?: string
  base64Length?: number
  error?: string
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function initialValues(prompts: StepInputPrompt[]): Record<string, string> {
  const initial: Record<string, string> = {}
  for (const item of prompts) {
    initial[item.id] = ''
  }
  return initial
}

function initialFileModes(prompts: StepInputPrompt[]): Record<string, FileEncodingMode> {
  const modes: Record<string, FileEncodingMode> = {}
  for (const item of prompts) {
    if (item.inputType === 'file') {
      modes[item.id] = item.fileMode ?? 'base64'
    }
  }
  return modes
}

export function SequencePromptModal({ prompt, onSubmit, onCancel }: SequencePromptModalProps) {
  const [values, setValues] = useState<Record<string, string>>(() => initialValues(prompt.prompts))
  const [fileModes, setFileModes] = useState<Record<string, FileEncodingMode>>(() => initialFileModes(prompt.prompts))
  const [fileMeta, setFileMeta] = useState<Record<string, SelectedFileMeta>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [validationError, setValidationError] = useState<string | null>(null)

  useEffect(() => {
    setValues(initialValues(prompt.prompts))
    setFileModes(initialFileModes(prompt.prompts))
    setFileMeta({})
    setRevealed({})
    setValidationError(null)
  }, [prompt.runId, prompt.stepId, prompt.prompts])

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onCancel])

  async function handlePickFile(item: StepInputPrompt) {
    if (!window.perseid?.pickFile) return
    const mode = fileModes[item.id] ?? item.fileMode ?? 'base64'
    const result = await window.perseid.pickFile({
      title: item.label || 'Select file',
      accept: item.accept,
      includePreview: mode !== 'file',
      base64Format: mode === 'dataUrl' ? 'dataUrl' : 'base64'
    })
    if (result.cancelled || !result.filePath) return
    setValidationError(null)
    setValues((current) => ({ ...current, [item.id]: result.filePath! }))
    setFileMeta((current) => ({
      ...current,
      [item.id]: {
        fileName: result.fileName ?? result.filePath!,
        mimeType: result.mimeType ?? 'application/octet-stream',
        sizeBytes: result.sizeBytes ?? 0,
        base64Preview: result.base64Preview,
        base64Length: result.base64Length,
        error: result.error
      }
    }))
  }

  async function handleChangeFileMode(item: StepInputPrompt, nextMode: FileEncodingMode) {
    setFileModes((current) => ({ ...current, [item.id]: nextMode }))
    const currentPath = values[item.id]?.trim()
    if (!currentPath || nextMode === 'file' || !window.perseid?.encodeFile) return
    const encoded = await window.perseid.encodeFile({
      filePath: currentPath,
      format: nextMode,
      previewOnly: true
    })
    setFileMeta((current) => {
      const prev = current[item.id]
      if (!encoded.ok) {
        return {
          ...current,
          [item.id]: {
            fileName: prev?.fileName ?? currentPath,
            mimeType: prev?.mimeType ?? 'application/octet-stream',
            sizeBytes: prev?.sizeBytes ?? 0,
            error: encoded.error
          }
        }
      }
      return {
        ...current,
        [item.id]: {
          fileName: encoded.fileName ?? prev?.fileName ?? currentPath,
          mimeType: encoded.mimeType ?? prev?.mimeType ?? 'application/octet-stream',
          sizeBytes: encoded.sizeBytes ?? prev?.sizeBytes ?? 0,
          base64Preview: encoded.preview,
          base64Length: encoded.length
        }
      }
    })
  }

  const hasMissingRequired = prompt.prompts.some((item) => !(values[item.id] ?? '').trim())

  function handleSubmit(event: FormEvent) {
    event.preventDefault()
    const missing = prompt.prompts.find((item) => !(values[item.id] ?? '').trim())
    if (missing) {
      setValidationError(
        missing.inputType === 'file'
          ? `Please choose a file for "${missing.label}".`
          : `Please enter a value for "${missing.label}".`
      )
      return
    }
    const modesToSend = Object.keys(fileModes).length > 0 ? fileModes : undefined
    onSubmit(values, modesToSend)
  }

  return (
    <div
      className="sequence-prompt-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sequence-prompt-title"
    >
      <form className="sequence-prompt-modal" onSubmit={handleSubmit}>
        <div className="sequence-prompt-header">
          <div className="sequence-prompt-step-meta">
            <span className="step-prompt-badge">
              Step {String(prompt.stepIndex + 1).padStart(2, '0')} / {String(prompt.totalSteps).padStart(2, '0')}
            </span>
            <span className="sequence-prompt-paused">Waiting for input</span>
          </div>
          <h2 id="sequence-prompt-title">
            {prompt.prompts.length === 1 ? prompt.prompts[0].label : 'Input required to continue'}
          </h2>
          <div className="sequence-prompt-target">
            <span className={`method-badge method-${prompt.method.toLowerCase()}`}>{prompt.method}</span>
            <strong>{prompt.requestName}</strong>
            <code>{prompt.url}</code>
          </div>
        </div>

        <div className="sequence-prompt-fields">
          {prompt.prompts.map((item, index) => {
            const isFilePrompt = item.inputType === 'file'
            const isMasked = Boolean(item.secret) && !revealed[item.id]
            const bodyTarget = item.bodyField?.trim()
            const selectedPath = values[item.id] ?? ''
            const meta = fileMeta[item.id]
            const currentMode = fileModes[item.id] ?? item.fileMode ?? 'base64'

            return (
              <div className="sequence-prompt-field" key={item.id}>
                <div className="sequence-prompt-label-row">
                  <label htmlFor={`seq-prompt-${item.id}`}>{item.label}</label>
                  <div className="sequence-prompt-targets">
                    {bodyTarget && <code className="prompt-target-chip">body.{bodyTarget}</code>}
                    <code className="prompt-target-chip">{`{{${item.variable}}}`}</code>
                  </div>
                </div>

                {isFilePrompt ? (
                  <div className="sequence-prompt-file-card">
                    <div className="sequence-prompt-file-row">
                      <button
                        type="button"
                        id={`seq-prompt-${item.id}`}
                        className="button button-small"
                        autoFocus={index === 0}
                        onClick={() => { void handlePickFile(item) }}
                      >
                        {selectedPath ? 'Change file' : 'Choose file…'}
                      </button>
                      <select
                        aria-label={`Encoding mode for ${item.label}`}
                        value={currentMode}
                        onChange={(event) => {
                          void handleChangeFileMode(item, event.target.value as FileEncodingMode)
                        }}
                      >
                        <option value="base64">Base64 (raw)</option>
                        <option value="dataUrl">Base64 (Data URL)</option>
                        <option value="file">Multipart file</option>
                      </select>
                    </div>

                    {selectedPath ? (
                      <div className="sequence-prompt-file-info">
                        <div className="sequence-prompt-file-name">
                          <strong>{meta?.fileName ?? selectedPath}</strong>
                          {meta && (
                            <span className="sequence-prompt-file-meta">
                              {formatFileSize(meta.sizeBytes)} · {meta.mimeType}
                            </span>
                          )}
                        </div>
                        <code className="sequence-prompt-file-path" title={selectedPath}>{selectedPath}</code>
                        {meta?.error ? (
                          <div className="request-error" role="alert">{meta.error}</div>
                        ) : currentMode !== 'file' && meta?.base64Preview ? (
                          <div className="sequence-prompt-file-preview">
                            <span>
                              {currentMode === 'dataUrl' ? 'Data URL' : 'Base64'} ({meta.base64Length?.toLocaleString()} chars)
                            </span>
                            <code>{meta.base64Preview}</code>
                          </div>
                        ) : currentMode === 'file' ? (
                          <small className="field-hint">Will upload as binary multipart file.</small>
                        ) : null}
                      </div>
                    ) : (
                      <div className="sequence-prompt-file-empty">
                        <span>
                          {currentMode === 'file'
                            ? 'Select a file to upload as multipart form data.'
                            : `Select a file to auto-convert to ${currentMode === 'dataUrl' ? 'Base64 Data URL' : 'Base64'}.`}
                        </span>
                        {item.accept?.trim() && <small>Allowed: {item.accept.trim()}</small>}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="sequence-prompt-input-wrap">
                    <input
                      id={`seq-prompt-${item.id}`}
                      type={isMasked ? 'password' : 'text'}
                      value={selectedPath}
                      placeholder={item.placeholder || `Enter ${item.variable}`}
                      autoFocus={index === 0}
                      autoComplete="one-time-code"
                      required
                      onChange={(event) => {
                        const nextValue = event.target.value
                        setValidationError(null)
                        setValues((current) => ({ ...current, [item.id]: nextValue }))
                      }}
                    />
                    {item.secret && (
                      <button
                        type="button"
                        className="button button-small button-secondary"
                        onClick={() => setRevealed((current) => ({ ...current, [item.id]: !current[item.id] }))}
                      >
                        {isMasked ? 'Show' : 'Hide'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>

        {validationError && (
          <div className="request-error" role="alert">{validationError}</div>
        )}

        <div className="sequence-prompt-actions">
          <button type="button" className="button button-secondary" onClick={onCancel}>
            Cancel sequence
          </button>
          <button type="submit" className="button" disabled={hasMissingRequired}>
            Continue sequence
          </button>
        </div>
      </form>
    </div>
  )
}
