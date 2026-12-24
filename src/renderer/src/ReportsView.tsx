import { useEffect, useMemo, useState } from 'react'
import { exportReportAsHtml, exportReportAsJunitXml, exportReportAsMarkdown } from '../../shared/report-export'
import type { RunReport, StepReport } from '../../shared/testing'
import { ResponseViewer } from './ResponseViewer'

function triggerFileDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'report'
}

interface ReportsViewProps {
  reports: RunReport[]
  onClear: () => void
}

function timestamp(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

function display(value: unknown): string {
  if (value === undefined) return '—'
  return JSON.stringify(value) ?? 'null'
}

function statusClass(status: string): string {
  return `run-status run-${status}`
}

const REPORT_PAGE_SIZE = 50
type StepStatusFilter = 'all' | 'failed' | 'passed' | 'other'

function StepDetail({ step, index }: { step: StepReport; index: number }) {
  const assertions = step.assertions ?? []
  const extractions = step.extractions ?? []
  return (
    <article className="report-step-card">
      <div className="report-step-heading">
        <div className="step-number">{String(index + 1).padStart(2, '0')}</div>
        <div className="report-step-title">
          <strong>
            {step.iterationIndex !== undefined && (
              <span className="sequence-result-iter-tag">Row {step.iterationIndex + 1}</span>
            )}{' '}
            {step.requestName}
          </strong>
          <small>
            {step.requestMethod ? `${step.requestMethod}${step.requestUrl ? ` ${step.requestUrl}` : ''} · ` : ''}
            {(step.durationMs ?? 0).toFixed(0)} ms
          </small>
        </div>
        <span className={statusClass(step.status)}>{step.status}</span>
      </div>
      {step.error && <p className="report-step-error">{step.error}</p>}
      {step.historyError && <p className="report-step-error">History: {step.historyError}</p>}
      {assertions.length > 0 && <div className="report-result-section"><strong>Assertions</strong>{assertions.map((assertion) => (
         <div className="report-check-row" key={assertion.assertionId}><span className={assertion.passed ? 'check-passed' : 'check-failed'}>{assertion.passed ? 'PASS' : 'FAIL'}</span><span>{assertion.message}</span><code>actual {display(assertion.actual)} / expected {display(assertion.expected)}</code></div>
      ))}</div>}
      {extractions.length > 0 && <div className="report-result-section"><strong>Extracted variables</strong>{extractions.map((extraction) => (
        <div className="report-check-row" key={extraction.extractionId}><span className={extraction.success ? 'check-passed' : 'check-failed'}>{extraction.success ? 'SET' : 'MISS'}</span><code>{`{{${extraction.variable}}}`}</code><span>{extraction.redacted ? '••••••••' : display(extraction.value)}</span></div>
      ))}</div>}
      {(step.variables ?? []).length > 0 && (
        <details className="report-result-section report-vars-details">
          <summary><strong>Runtime variables ({(step.variables ?? []).length})</strong></summary>
          <div className="runtime-vars-list">
            {(step.variables ?? []).map((v) => (
              <div className="runtime-var-row" key={v.key}>
                <span className={`var-source-pill is-${v.source}`}>{v.source}</span>
                <code className="runtime-var-key">{`{{${v.key}}}`}</code>
                <span className={`runtime-var-val ${v.redacted ? 'is-redacted' : ''}`}>
                  {v.redacted ? '••••••••' : (v.value || '—')}
                </span>
              </div>
            ))}
          </div>
        </details>
      )}
      {step.response && <ResponseViewer response={step.response} />}
    </article>
  )
}

export function ReportsView({ reports, onClear }: ReportsViewProps) {
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(reports[0]?.id ?? null)
  const [statusFilter, setStatusFilter] = useState<StepStatusFilter>('all')
  const [page, setPage] = useState(0)

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return reports
    return reports.filter((report) => [report.sequenceName, report.status, report.startedAt, report.error, ...(report.steps ?? []).slice(0, 200).map((step) => `${step.requestName} ${step.error}`)]
      .some((value) => String(value ?? '').toLowerCase().includes(term)))
  }, [reports, search])

  useEffect(() => {
    if (selectedId && !reports.some((report) => report.id === selectedId)) {
      setSelectedId(reports[0]?.id ?? null)
    }
  }, [reports, selectedId])

  useEffect(() => {
    setPage(0)
    setStatusFilter('all')
  }, [selectedId])

  const selected = reports.find((report) => report.id === selectedId)

  const stepCounts = useMemo(() => {
    if (!selected) return { all: 0, passed: 0, failed: 0, other: 0 }
    let passed = 0
    let failed = 0
    let other = 0
    const steps = selected.steps ?? []
    for (const s of steps) {
      if (s.status === 'passed') passed += 1
      else if (s.status === 'failed') failed += 1
      else other += 1
    }
    return { all: steps.length, passed, failed, other }
  }, [selected])

  const filteredStepEntries = useMemo(() => {
    if (!selected) return []
    const out: Array<{ step: StepReport; index: number }> = []
    const steps = selected.steps ?? []
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]
      if (statusFilter === 'all') {
        out.push({ step, index: i })
      } else if (statusFilter === 'passed' && step.status === 'passed') {
        out.push({ step, index: i })
      } else if (statusFilter === 'failed' && step.status === 'failed') {
        out.push({ step, index: i })
      } else if (statusFilter === 'other' && step.status !== 'passed' && step.status !== 'failed') {
        out.push({ step, index: i })
      }
    }
    return out
  }, [selected, statusFilter])

  const totalPages = Math.max(1, Math.ceil(filteredStepEntries.length / REPORT_PAGE_SIZE))
  const safePage = Math.min(page, totalPages - 1)
  const pageStart = safePage * REPORT_PAGE_SIZE
  const visibleStepEntries = filteredStepEntries.slice(pageStart, pageStart + REPORT_PAGE_SIZE)

  return (
    <div className="history-grid reports-grid">
      <section className="collection-panel history-list-panel">
        <div className="panel-heading history-heading">
           <div><h2>Reports <span className="count-badge">{reports.length}</span></h2></div>
          <button type="button" className="button button-small button-secondary" disabled={reports.length === 0} onClick={() => {
            if (window.confirm('Clear all saved sequence reports?')) onClear()
          }}>Clear</button>
        </div>
        <div className="history-search"><input aria-label="Search sequence reports" placeholder="Search reports…" value={search} onChange={(event) => setSearch(event.target.value)} /></div>
        <div className="history-list">
          {filtered.length === 0 ? (
            <div className="empty-state compact"><strong>{reports.length === 0 ? 'No run reports' : 'No matches'}</strong><p>{reports.length === 0 ? 'Run a sequence to create a local report.' : 'Try a sequence name, step name, or result.'}</p></div>
          ) : filtered.map((report) => (
            <button type="button" className={`history-row report-list-row ${selectedId === report.id ? 'selected' : ''}`} key={report.id} onClick={() => setSelectedId(report.id)}>
              <div className="history-row-top"><span className={statusClass(report.status)}>{report.status}</span><span className="history-status">{(report.durationMs ?? 0).toFixed(0)} ms</span></div>
              <strong>{report.sequenceName}</strong>
               <span className="history-url">{(report.steps ?? []).length.toLocaleString()} steps / {(report.steps ?? []).filter((step) => step.status === 'passed').length.toLocaleString()} passed</span>
              <small>{timestamp(report.startedAt)}</small>
            </button>
          ))}
        </div>
      </section>

      <section className="history-detail editor-panel">
        {!selected ? (
           <div className="empty-state"><h2>Select a run report</h2><p>Review per-step requests, assertions, extractions, and responses.</p></div>
        ) : (
          <div className="report-detail-content">
            <header className="report-detail-header">
               <div><h2>{selected.sequenceName}</h2><p>{(selected.steps ?? []).length.toLocaleString()} steps / {(selected.durationMs ?? 0).toFixed(0)} ms / {timestamp(selected.startedAt)}</p></div>
               <div className="report-header-right">
                 <div className="button-row">
                   <button
                     type="button"
                     className="button button-small button-secondary"
                     onClick={() => triggerFileDownload(`${slugify(selected.sequenceName)}-report.md`, exportReportAsMarkdown(selected), 'text/markdown;charset=utf-8')}
                   >
                     Markdown
                   </button>
                   <button
                     type="button"
                     className="button button-small button-secondary"
                     onClick={() => triggerFileDownload(`${slugify(selected.sequenceName)}-report.html`, exportReportAsHtml(selected), 'text/html;charset=utf-8')}
                   >
                     HTML
                   </button>
                   <button
                     type="button"
                     className="button button-small button-secondary"
                     onClick={() => triggerFileDownload(`${slugify(selected.sequenceName)}-junit.xml`, exportReportAsJunitXml(selected), 'application/xml;charset=utf-8')}
                   >
                     JUnit XML
                   </button>
                 </div>
                 <span className={`${statusClass(selected.status)} report-status-large`}>{selected.status}</span>
               </div>
            </header>
            {selected.error && <div className="request-error">{selected.error}</div>}
            {selected.persistenceError && <div className="request-error">Report persistence failed: {selected.persistenceError}</div>}
            {(selected.steps ?? []).length > REPORT_PAGE_SIZE && (
              <div className="report-pagination-bar">
                <div className="button-row">
                  <button
                    type="button"
                    className={`button button-small ${statusFilter === 'all' ? '' : 'button-secondary'}`}
                    onClick={() => { setStatusFilter('all'); setPage(0) }}
                  >
                    All ({stepCounts.all.toLocaleString()})
                  </button>
                  <button
                    type="button"
                    className={`button button-small ${statusFilter === 'passed' ? '' : 'button-secondary'}`}
                    onClick={() => { setStatusFilter('passed'); setPage(0) }}
                  >
                    Passed ({stepCounts.passed.toLocaleString()})
                  </button>
                  <button
                    type="button"
                    className={`button button-small ${statusFilter === 'failed' ? '' : 'button-secondary'}`}
                    onClick={() => { setStatusFilter('failed'); setPage(0) }}
                  >
                    Failed ({stepCounts.failed.toLocaleString()})
                  </button>
                  {stepCounts.other > 0 && (
                    <button
                      type="button"
                      className={`button button-small ${statusFilter === 'other' ? '' : 'button-secondary'}`}
                      onClick={() => { setStatusFilter('other'); setPage(0) }}
                    >
                      Other ({stepCounts.other.toLocaleString()})
                    </button>
                  )}
                </div>
                <div className="button-row">
                  <span className="report-pagination-info">
                    Showing {filteredStepEntries.length === 0 ? 0 : pageStart + 1}–{Math.min(pageStart + REPORT_PAGE_SIZE, filteredStepEntries.length)} of {filteredStepEntries.length.toLocaleString()}
                  </span>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    disabled={safePage <= 0}
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                  >
                    Prev
                  </button>
                  <button
                    type="button"
                    className="button button-small button-secondary"
                    disabled={safePage >= totalPages - 1}
                    onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                  >
                    Next
                  </button>
                </div>
              </div>
            )}
            <div className="report-steps">
              {visibleStepEntries.map(({ step, index }) => (
                <StepDetail
                  step={step}
                  index={index}
                  key={`${step.iterationIndex ?? 0}:${step.stepId}:${index}`}
                />
              ))}
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
