import { useEffect } from 'react'
import type { RunReport } from '../../shared/testing'

interface SequenceResultModalProps {
  report: RunReport
  onClose: () => void
  onRunAgain: () => void
  onViewReports?: () => void
}

export function SequenceResultModal({
  report,
  onClose,
  onRunAgain,
  onViewReports
}: SequenceResultModalProps) {
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  const passedCount = report.steps.filter((s) => s.status === 'passed').length
  const failedCount = report.steps.filter((s) => s.status === 'failed').length
  const skippedCount = report.steps.filter((s) => s.status === 'skipped' || s.status === 'cancelled').length
  const iterations = report.iterations
  const passedIterations = iterations ? iterations.filter((iter) => iter.status === 'passed').length : 0

  const title =
    report.status === 'passed'
      ? 'Sequence completed'
      : report.status === 'cancelled'
        ? 'Sequence cancelled'
        : 'Sequence failed'

  return (
    <div
      className="sequence-prompt-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className="sequence-result-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sequence-result-title"
      >
        <div className="sequence-result-header">
          <div className="sequence-result-title-row">
            <span className={`run-status run-${report.status}`}>{report.status}</span>
            <h2 id="sequence-result-title">{title}</h2>
          </div>
          <p className="sequence-result-subtitle">
            {report.sequenceName}
            {iterations ? ` · ${passedIterations}/${iterations.length} data rows passed` : ''}
          </p>
        </div>

        <dl className="sequence-result-stats">
          <div>
            <dt>Passed</dt>
            <dd className="stat-ok">{passedCount}</dd>
          </div>
          <div>
            <dt>Failed</dt>
            <dd className={failedCount > 0 ? 'stat-bad' : ''}>{failedCount}</dd>
          </div>
          <div>
            <dt>Skipped</dt>
            <dd>{skippedCount}</dd>
          </div>
          <div>
            <dt>Duration</dt>
            <dd>{report.durationMs.toFixed(0)} ms</dd>
          </div>
        </dl>

        {report.error && (
          <div className="request-error" role="alert">{report.error}</div>
        )}

        <div className="sequence-result-steps">
          {report.steps.map((step, index) => {
            const failedAssertion = step.assertions.find((a) => !a.passed)
            const detail = step.error ?? failedAssertion?.message
            return (
              <div
                className={`sequence-result-step is-${step.status}`}
                key={`${step.iterationIndex ?? 0}:${step.stepId}:${index}`}
              >
                <div className="sequence-result-step-main">
                  {step.iterationIndex !== undefined && (
                    <span className="sequence-result-iter-tag">Row {step.iterationIndex + 1}</span>
                  )}
                  <span className="seq-node-index">{String(index + 1).padStart(2, '0')}</span>
                  <strong>{step.requestName}</strong>
                  {step.response?.status !== undefined && (
                    <span className="sequence-result-http">{step.response.status}</span>
                  )}
                  {step.attempts && step.attempts > 1 && (
                    <span className="sequence-result-iter-tag">{step.attempts} attempts</span>
                  )}
                </div>
                <div className="sequence-result-step-meta">
                  <span className="sequence-result-time">{step.durationMs.toFixed(0)} ms</span>
                  <span className={`run-status run-${step.status}`}>{step.status}</span>
                </div>
                {detail && <p className="sequence-result-step-error">{detail}</p>}
              </div>
            )
          })}
        </div>

        <div className="sequence-prompt-actions">
          {onViewReports && (
            <button
              type="button"
              className="button button-small button-secondary"
              onClick={() => {
                onClose()
                onViewReports()
              }}
            >
              View full report
            </button>
          )}
          <button
            type="button"
            className="button button-small button-secondary"
            onClick={() => {
              onClose()
              onRunAgain()
            }}
          >
            Run again
          </button>
          <button type="button" className="button button-small" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
