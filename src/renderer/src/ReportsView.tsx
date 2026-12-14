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

function StepDetail({ step, index }: { step: StepReport; index: number }) {
  return (
    <article className="report-step-card">
      <div className="report-step-heading">
        <div className="step-number">{String(index + 1).padStart(2, '0')}</div>
        <div className="report-step-title">
          <strong>{step.requestName}</strong>
          <small>
            {step.requestMethod ? `${step.requestMethod}${step.requestUrl ? ` ${step.requestUrl}` : ''} · ` : ''}
            {step.durationMs.toFixed(0)} ms
          </small>
        </div>
        <span className={statusClass(step.status)}>{step.status}</span>
      </div>
      {step.error && <p className="report-step-error">{step.error}</p>}
      {step.historyError && <p className="report-step-error">History: {step.historyError}</p>}
      {step.assertions.length > 0 && <div className="report-result-section"><strong>Assertions</strong>{step.assertions.map((assertion) => (
         <div className="report-check-row" key={assertion.assertionId}><span className={assertion.passed ? 'check-passed' : 'check-failed'}>{assertion.passed ? 'PASS' : 'FAIL'}</span><span>{assertion.message}</span><code>actual {display(assertion.actual)} / expected {display(assertion.expected)}</code></div>
      ))}</div>}
      {step.extractions.length > 0 && <div className="report-result-section"><strong>Extracted variables</strong>{step.extractions.map((extraction) => (
        <div className="report-check-row" key={extraction.extractionId}><span className={extraction.success ? 'check-passed' : 'check-failed'}>{extraction.success ? 'SET' : 'MISS'}</span><code>{`{{${extraction.variable}}}`}</code><span>{extraction.redacted ? '••••••••' : display(extraction.value)}</span></div>
      ))}</div>}
      {step.response && <ResponseViewer response={step.response} />}
    </article>
  )
}

export function ReportsView({ reports, onClear }: ReportsViewProps) {
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(reports[0]?.id ?? null)
  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase()
    if (!term) return reports
    return reports.filter((report) => [report.sequenceName, report.status, report.startedAt, report.error, ...report.steps.map((step) => `${step.requestName} ${step.error}`)]
      .some((value) => String(value ?? '').toLowerCase().includes(term)))
  }, [reports, search])

  useEffect(() => {
    if (selectedId && !reports.some((report) => report.id === selectedId)) {
      setSelectedId(reports[0]?.id ?? null)
    }
  }, [reports, selectedId])

  const selected = reports.find((report) => report.id === selectedId)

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
              <div className="history-row-top"><span className={statusClass(report.status)}>{report.status}</span><span className="history-status">{report.durationMs.toFixed(0)} ms</span></div>
              <strong>{report.sequenceName}</strong>
               <span className="history-url">{report.steps.length} steps / {report.steps.filter((step) => step.status === 'passed').length} passed</span>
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
               <div><h2>{selected.sequenceName}</h2><p>{selected.steps.length} steps / {selected.durationMs.toFixed(0)} ms / {timestamp(selected.startedAt)}</p></div>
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
            <div className="report-steps">{selected.steps.map((step, index) => <StepDetail step={step} index={index} key={step.stepId} />)}</div>
          </div>
        )}
      </section>
    </div>
  )
}
