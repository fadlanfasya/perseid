import { useEffect } from 'react'
import type { RunReport } from '../../shared/testing'

interface SequenceResultModalProps {
  report: RunReport
  isActive?: boolean
  onClose: () => void
  onRunAgain: () => void
  onViewReports?: () => void
}

export function SequenceResultModal({
  report,
  isActive = true,
  onClose,
  onRunAgain,
  onViewReports
}: SequenceResultModalProps) {
  useEffect(() => {
    if (!isActive) return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isActive, onClose])

  const steps = report.steps ?? []
  const passedCount = steps.filter((s) => s.status === 'passed').length
  const failedCount = steps.filter((s) => s.status === 'failed').length
  const skippedCount = steps.filter((s) => s.status === 'skipped' || s.status === 'cancelled').length
  const iterations = report.iterations
  const passedIterations = iterations ? iterations.filter((iter) => iter.status === 'passed').length : 0

  const MAX_VISIBLE_STEPS = 200
  const visibleStepEntries: Array<{ step: RunReport['steps'][number]; index: number }> = []
  if (steps.length <= MAX_VISIBLE_STEPS) {
    for (let i = 0; i < steps.length; i += 1) {
      visibleStepEntries.push({ step: steps[i], index: i })
    }
  } else {
    const included = new Set<number>()
    // Prioritize failed/cancelled entries first (up to 100), then fill up to MAX_VISIBLE_STEPS
    for (let i = 0; i < steps.length && visibleStepEntries.length < 100; i += 1) {
      if (steps[i].status === 'failed' || steps[i].status === 'cancelled') {
        visibleStepEntries.push({ step: steps[i], index: i })
        included.add(i)
      }
    }
    for (let i = 0; i < steps.length && visibleStepEntries.length < MAX_VISIBLE_STEPS; i += 1) {
      if (!included.has(i)) {
        visibleStepEntries.push({ step: steps[i], index: i })
      }
    }
    visibleStepEntries.sort((a, b) => a.index - b.index)
  }
  const hiddenStepCount = steps.length - visibleStepEntries.length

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
            {iterations ? ` · ${passedIterations.toLocaleString()}/${iterations.length.toLocaleString()} data rows passed` : ''}
          </p>
        </div>

        <dl className="sequence-result-stats">
          <div>
            <dt>Passed</dt>
            <dd className="stat-ok">{passedCount.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Failed</dt>
            <dd className={failedCount > 0 ? 'stat-bad' : ''}>{failedCount.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Skipped</dt>
            <dd>{skippedCount.toLocaleString()}</dd>
          </div>
          <div>
            <dt>Duration</dt>
            <dd>{(report.durationMs ?? 0).toFixed(0)} ms</dd>
          </div>
        </dl>

        {report.error && (
          <div className="request-error" role="alert">{report.error}</div>
        )}

        <div className="sequence-result-steps">
          {hiddenStepCount > 0 && (
            <p className="sequence-result-subtitle">
              Showing {visibleStepEntries.length} of {steps.length.toLocaleString()} step results ({hiddenStepCount.toLocaleString()} omitted for speed).
            </p>
          )}
          {visibleStepEntries.map(({ step, index }) => {
            const failedAssertion = (step.assertions ?? []).find((a) => !a.passed)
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
                  <span className="sequence-result-time">{(step.durationMs ?? 0).toFixed(0)} ms</span>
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
