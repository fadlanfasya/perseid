import type { Collection, CollectionFolder, RequestDefinition, ResponseSummary } from './domain'
import type { RunReport, StepReport } from './testing'

const MAX_PRETTY_JSON_CHARS = 250_000
const MAX_HIGHLIGHT_JSON_CHARS = 180_000

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function formatJsonValue(value: unknown): string {
  if (value === undefined) return '—'
  return JSON.stringify(value) ?? 'null'
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 ms'
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = ((ms % 60_000) / 1000).toFixed(1)
  return `${minutes}m ${seconds}s`
}

function formatPercent(part: number, total: number): string {
  if (total <= 0) return '0.0%'
  return `${((part / total) * 100).toFixed(1)}%`
}

function safeCodeFence(content: string): string {
  const matches = content.match(/`+/g)
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0
  return '`'.repeat(Math.max(3, longest + 1))
}

function getHeaderValue(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase()
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return val
  }
  return undefined
}

interface ParsedBodyInfo {
  lang: 'json' | 'xml' | 'html' | 'text'
  label: 'JSON' | 'XML' | 'HTML' | 'Text'
  raw: string
  pretty: string
  isJson: boolean
}

function inspectResponseBody(response: ResponseSummary): ParsedBodyInfo {
  const raw = response.bodyPreview ?? ''
  const trimmed = raw.trim()
  const contentType = (getHeaderValue(response.headers ?? {}, 'content-type') ?? '').toLowerCase()

  const looksLikeJson =
    contentType.includes('json') ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))

  if (trimmed && looksLikeJson && raw.length <= MAX_PRETTY_JSON_CHARS) {
    try {
      const parsed = JSON.parse(trimmed)
      return {
        lang: 'json',
        label: 'JSON',
        raw,
        pretty: JSON.stringify(parsed, null, 2),
        isJson: true
      }
    } catch {
      // Fall through to content-type/text detection
    }
  }

  if (contentType.includes('html') || /^<!doctype html|^<html[\s>]/i.test(trimmed)) {
    return { lang: 'html', label: 'HTML', raw, pretty: raw, isJson: false }
  }
  if (contentType.includes('xml') || /^<\?xml/i.test(trimmed)) {
    return { lang: 'xml', label: 'XML', raw, pretty: raw, isJson: false }
  }
  if (contentType.includes('json')) {
    return { lang: 'json', label: 'JSON', raw, pretty: raw, isJson: false }
  }
  return { lang: 'text', label: 'Text', raw, pretty: raw, isJson: false }
}

function highlightJsonHtml(prettyJson: string): string {
  const escaped = escapeHtml(prettyJson)
  if (prettyJson.length > MAX_HIGHLIGHT_JSON_CHARS) {
    return escaped
  }
  return escaped.replace(
    /(&quot;(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\&]|&(?!quot;))*&quot;(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g,
    (match) => {
      if (match.startsWith('&quot;')) {
        if (match.endsWith(':')) {
          const colonIndex = match.lastIndexOf(':')
          return `<span class="tok-key">${match.slice(0, colonIndex)}</span>:`
        }
        return `<span class="tok-str">${match}</span>`
      }
      if (match === 'true' || match === 'false') {
        return `<span class="tok-bool">${match}</span>`
      }
      if (match === 'null') {
        return `<span class="tok-null">${match}</span>`
      }
      return `<span class="tok-num">${match}</span>`
    }
  )
}

function getHttpStatusClass(status?: number): string {
  if (status === undefined) return 'http-none'
  if (status >= 200 && status < 300) return 'http-2xx'
  if (status >= 300 && status < 400) return 'http-3xx'
  if (status >= 400 && status < 500) return 'http-4xx'
  if (status >= 500) return 'http-5xx'
  return 'http-none'
}

function getMethodClass(method?: string): string {
  const m = (method ?? '').toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'method-get'
  if (m === 'POST') return 'method-post'
  if (m === 'PUT') return 'method-put'
  if (m === 'PATCH') return 'method-patch'
  if (m === 'DELETE') return 'method-delete'
  return 'method-other'
}

interface ReportStats {
  totalSteps: number
  passedSteps: number
  failedSteps: number
  skippedSteps: number
  cancelledSteps: number
  passRate: number
  totalAssertions: number
  passedAssertions: number
  failedAssertions: number
  totalResponseBytes: number
  avgStepDurationMs: number
  slowestStepIndex: number
  totalIterations: number
  passedIterations: number
  failedIterations: number
  cancelledIterations: number
}

function computeReportStats(report: RunReport): ReportStats {
  let passedSteps = 0
  let failedSteps = 0
  let skippedSteps = 0
  let cancelledSteps = 0
  let totalAssertions = 0
  let passedAssertions = 0
  let totalResponseBytes = 0
  let executedDurationSum = 0
  let executedCount = 0
  let slowestStepIndex = -1
  let maxDuration = -1

  report.steps.forEach((step, idx) => {
    if (step.status === 'passed') passedSteps += 1
    else if (step.status === 'failed') failedSteps += 1
    else if (step.status === 'skipped') skippedSteps += 1
    else if (step.status === 'cancelled') cancelledSteps += 1

    for (const a of step.assertions) {
      totalAssertions += 1
      if (a.passed) passedAssertions += 1
    }

    if (step.response?.sizeBytes) {
      totalResponseBytes += step.response.sizeBytes
    }
    if (step.status === 'passed' || step.status === 'failed') {
      executedDurationSum += step.durationMs
      executedCount += 1
    }
    if (step.durationMs > maxDuration) {
      maxDuration = step.durationMs
      slowestStepIndex = idx
    }
  })

  const totalSteps = report.steps.length
  const passRate = totalSteps > 0 ? (passedSteps / totalSteps) * 100 : 0
  const iterations = report.iterations ?? []

  return {
    totalSteps,
    passedSteps,
    failedSteps,
    skippedSteps,
    cancelledSteps,
    passRate,
    totalAssertions,
    passedAssertions,
    failedAssertions: totalAssertions - passedAssertions,
    totalResponseBytes,
    avgStepDurationMs: executedCount > 0 ? executedDurationSum / executedCount : 0,
    slowestStepIndex,
    totalIterations: iterations.length,
    passedIterations: iterations.filter((i) => i.status === 'passed').length,
    failedIterations: iterations.filter((i) => i.status === 'failed').length,
    cancelledIterations: iterations.filter((i) => i.status === 'cancelled').length
  }
}

function getIterationData(report: RunReport, step: StepReport): Record<string, string> | undefined {
  if (step.iterationIndex === undefined || !report.iterations) return undefined
  return report.iterations.find((iter) => iter.index === step.iterationIndex)?.data
}

function getStepAnchorId(index: number): string {
  return `step-${index + 1}`
}

function isSafeImageDataUrl(value?: string): value is string {
  return typeof value === 'string' && /^data:image\/[a-z0-9.+-]+;base64,/i.test(value)
}

function normalizeReport(report: RunReport): RunReport {
  return {
    ...report,
    durationMs: report.durationMs ?? 0,
    steps: (report.steps ?? []).map((step) => ({
      ...step,
      durationMs: step.durationMs ?? 0,
      assertions: step.assertions ?? [],
      extractions: step.extractions ?? []
    })),
    ...(report.iterations
      ? {
          iterations: report.iterations.map((iter) => ({
            ...iter,
            data: iter.data ?? {},
            durationMs: iter.durationMs ?? 0,
            steps: (iter.steps ?? []).map((step) => ({
              ...step,
              durationMs: step.durationMs ?? 0,
              assertions: step.assertions ?? [],
              extractions: step.extractions ?? []
            }))
          }))
        }
      : {})
  }
}

export function exportReportAsMarkdown(rawReport: RunReport): string {
  const report = normalizeReport(rawReport)
  const stats = computeReportStats(report)
  const assertionSummary =
    stats.totalAssertions > 0
      ? `${stats.passedAssertions} / ${stats.totalAssertions} (${formatPercent(stats.passedAssertions, stats.totalAssertions)})`
      : 'None'

  const lines: string[] = [
    `# Perseid Run Report — ${report.sequenceName}`,
    '',
    `> **Status:** \`${report.status.toUpperCase()}\` · **Pass Rate:** \`${formatPercent(stats.passedSteps, stats.totalSteps)}\` (${stats.passedSteps}/${stats.totalSteps} steps) · **Duration:** \`${formatDuration(report.durationMs)}\` · **Assertions:** \`${stats.passedAssertions}/${stats.totalAssertions}\``,
    '',
    `- **Run ID:** \`${report.id}\``,
    `- **Status:** ${report.status.toUpperCase()}`,
    `- **Started:** ${report.startedAt}`,
    `- **Finished:** ${report.finishedAt}`,
    `- **Duration:** ${report.durationMs.toFixed(0)} ms (${formatDuration(report.durationMs)})`,
    `- **Steps passed:** ${stats.passedSteps} / ${stats.totalSteps} (${formatPercent(stats.passedSteps, stats.totalSteps)})`,
    `- **Assertions passed:** ${assertionSummary}`,
    `- **Total Response Size:** ${formatBytes(stats.totalResponseBytes)}`,
    ''
  ]

  if (report.error) {
    lines.push(`> **Run Error:** ${report.error}`, '')
  }
  if (report.persistenceError) {
    lines.push(`> **Persistence Error:** ${report.persistenceError}`, '')
  }

  lines.push(
    '## Summary',
    '',
    '| Status | Count | Share |',
    '| --- | ---: | ---: |',
    `| Passed | ${stats.passedSteps} | ${formatPercent(stats.passedSteps, stats.totalSteps)} |`,
    `| Failed | ${stats.failedSteps} | ${formatPercent(stats.failedSteps, stats.totalSteps)} |`,
    `| Skipped | ${stats.skippedSteps} | ${formatPercent(stats.skippedSteps, stats.totalSteps)} |`,
    `| Cancelled | ${stats.cancelledSteps} | ${formatPercent(stats.cancelledSteps, stats.totalSteps)} |`,
    `| **Total** | **${stats.totalSteps}** | **100.0%** |`,
    ''
  )

  if (report.iterations && report.iterations.length > 0) {
    lines.push(
      '### Data Iterations',
      '',
      '| Row | Status | Steps Passed | Duration | Input Data |',
      '| --- | --- | ---: | ---: | --- |'
    )
    for (const iter of report.iterations) {
      const iterSteps = iter.steps ?? []
      const iterData = iter.data ?? {}
      const iterPassed = iterSteps.filter((s) => s.status === 'passed').length
      const dataSummary = Object.entries(iterData)
        .map(([k, v]) => `\`${escapeMarkdownCell(k)}=${escapeMarkdownCell(v)}\``)
        .join(', ') || '—'
      lines.push(
        `| Row #${iter.index + 1} | ${iter.status.toUpperCase()} | ${iterPassed}/${iterSteps.length} | ${formatDuration(iter.durationMs)} | ${dataSummary} |`
      )
    }
    lines.push('')
  }

  lines.push(
    '## Overview',
    '',
    '| # | Step | Request | HTTP | Assertions | Duration | Size | Status |',
    '| ---: | --- | --- | --- | ---: | ---: | ---: | --- |'
  )
  report.steps.forEach((step, index) => {
    const iterPrefix = step.iterationIndex !== undefined ? `[Row #${step.iterationIndex + 1}] ` : ''
    const reqLabel = step.requestMethod
      ? `\`${step.requestMethod}\`${step.requestUrl ? ` \`${escapeMarkdownCell(step.requestUrl)}\`` : ''}`
      : '—'
    const httpLabel = step.response?.status !== undefined ? `\`${step.response.status}\`` : '—'
    const stepAssertPassed = step.assertions.filter((a) => a.passed).length
    const assertLabel = step.assertions.length > 0 ? `${stepAssertPassed}/${step.assertions.length}` : '—'
    const sizeLabel = step.response ? formatBytes(step.response.sizeBytes) : '—'
    lines.push(
      `| ${index + 1} | ${escapeMarkdownCell(`${iterPrefix}${step.requestName}`)} | ${reqLabel} | ${httpLabel} | ${assertLabel} | ${step.durationMs.toFixed(0)} ms | ${sizeLabel} | ${step.status.toUpperCase()} |`
    )
  })
  lines.push('')

  lines.push('## Steps', '')

  report.steps.forEach((step, index) => {
    const iterPrefix = step.iterationIndex !== undefined ? `[Row #${step.iterationIndex + 1}] ` : ''
    const attemptSuffix = step.attempts && step.attempts > 1 ? `, ${step.attempts} attempts` : ''
    lines.push(
      `### ${index + 1}. ${iterPrefix}${step.requestName} — ${step.status.toUpperCase()} (${step.durationMs.toFixed(0)} ms${attemptSuffix})`
    )
    lines.push('')

    if (step.requestMethod || step.requestUrl) {
      const reqText = [step.requestMethod, step.requestUrl].filter(Boolean).join(' ')
      lines.push(`- **Request:** \`${reqText}\``)
    }
    if (step.response?.status !== undefined) {
      const truncNote = step.response.truncated ? ' · truncated' : ''
      const sizeDisplay =
        step.response.sizeBytes >= 1024
          ? `${formatBytes(step.response.sizeBytes)} (${step.response.sizeBytes} B)`
          : `${step.response.sizeBytes} B`
      lines.push(
        `- **HTTP Status:** \`${step.response.status}\` (${sizeDisplay} · ${step.response.durationMs.toFixed(0)} ms${truncNote})`
      )
    }
    if (step.startedAt) {
      lines.push(`- **Started:** ${step.startedAt}`)
    }
    if (step.delayedMs && step.delayedMs > 0) {
      lines.push(`- **Delay:** ${step.delayedMs} ms`)
    }
    const iterData = getIterationData(report, step)
    if (iterData && Object.keys(iterData).length > 0) {
      const pairs = Object.entries(iterData)
        .map(([k, v]) => `\`${k}=${v}\``)
        .join(', ')
      lines.push(`- **Iteration Data:** ${pairs}`)
    }
    if (step.error) {
      lines.push(`- **Error:** ${step.error}`)
    }
    if (step.historyError) {
      lines.push(`- **History Error:** ${step.historyError}`)
    }

    if (step.assertions.length > 0) {
      lines.push(
        '',
        '#### Assertions',
        '',
        '| Result | Assertion | Actual | Expected |',
        '| --- | --- | --- | --- |'
      )
      for (const a of step.assertions) {
        lines.push(
          `| ${a.passed ? 'PASS' : 'FAIL'} | ${escapeMarkdownCell(a.message ?? a.assertionId)} | \`${escapeMarkdownCell(formatJsonValue(a.actual))}\` | \`${escapeMarkdownCell(formatJsonValue(a.expected))}\` |`
        )
      }
    }

    if (step.extractions.length > 0) {
      lines.push('', '**Extracted variables:**')
      for (const e of step.extractions) {
        const displayVal = e.redacted ? '••••••••' : formatJsonValue(e.value)
        lines.push(`- \`{{${e.variable}}}\`: ${e.success ? displayVal : `MISS (${e.message ?? 'not found'})`}`)
      }
    }

    if (step.response) {
      const headerEntries = Object.entries(step.response.headers ?? {})
      const bodyInfo = inspectResponseBody(step.response)
      lines.push('', '#### Response', '')

      if (headerEntries.length > 0) {
        lines.push(
          '<details>',
          `<summary>Response Headers (${headerEntries.length})</summary>`,
          '',
          '| Header | Value |',
          '| --- | --- |'
        )
        for (const [key, val] of headerEntries) {
          lines.push(`| \`${escapeMarkdownCell(key)}\` | \`${escapeMarkdownCell(val)}\` |`)
        }
        lines.push('', '</details>', '')
      }

      const openAttr = step.status === 'failed' ? ' open' : ''
      const bodyMeta = `${bodyInfo.label} · ${formatBytes(step.response.sizeBytes)}${step.response.truncated ? ' · truncated' : ''}`
      lines.push(`<details${openAttr}>`, `<summary>Response Body (${bodyMeta})</summary>`, '')

      if (step.response.truncated) {
        lines.push(`> _Response preview was truncated (total response size: ${formatBytes(step.response.sizeBytes)})._`, '')
      }

      if (bodyInfo.pretty.length > 0) {
        const fence = safeCodeFence(bodyInfo.pretty)
        lines.push(`${fence}${bodyInfo.lang}`, bodyInfo.pretty, fence, '')
      } else if (isSafeImageDataUrl(step.response.bodyDataUrl)) {
        lines.push(`_Binary image response captured (${formatBytes(step.response.sizeBytes)})._`, '')
      } else {
        lines.push('_Empty response body._', '')
      }
      lines.push('</details>')
    }

    lines.push('')
  })

  return lines.join('\n')
}

function buildDonutSvg(stats: ReportStats): string {
  const radius = 52
  const circumference = 2 * Math.PI * radius
  const segments: Array<{ count: number; color: string; status: string }> = [
    { count: stats.passedSteps, color: 'var(--ok)', status: 'passed' },
    { count: stats.failedSteps, color: 'var(--bad)', status: 'failed' },
    { count: stats.skippedSteps, color: 'var(--warn)', status: 'skipped' },
    { count: stats.cancelledSteps, color: 'var(--cancel)', status: 'cancelled' }
  ]

  let offset = 0
  const arcs =
    stats.totalSteps > 0
      ? segments
          .filter((seg) => seg.count > 0)
          .map((seg) => {
            const len = (seg.count / stats.totalSteps) * circumference
            const dash = `${len.toFixed(2)} ${Math.max(0, circumference - len).toFixed(2)}`
            const el = `<circle cx="70" cy="70" r="${radius}" fill="none" stroke="${seg.color}" stroke-width="14" stroke-dasharray="${dash}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 70 70)" />`
            offset += len
            return el
          })
          .join('')
      : ''

  const rateText = stats.totalSteps > 0 ? `${Math.round(stats.passRate)}%` : '0%'

  return `<svg class="donut-svg" viewBox="0 0 140 140" role="img" aria-label="Step status distribution: ${escapeHtml(rateText)} passed">
    <circle cx="70" cy="70" r="${radius}" fill="none" stroke="var(--rule)" stroke-width="14" />
    ${arcs}
    <text x="70" y="67" text-anchor="middle" class="donut-pct">${escapeHtml(rateText)}</text>
    <text x="70" y="85" text-anchor="middle" class="donut-sub">PASSED</text>
  </svg>`
}

function buildTimelineRows(report: RunReport): string {
  const reportStartMs = Date.parse(report.startedAt)
  const totalWindowMs = Math.max(
    report.durationMs,
    report.steps.reduce((acc, s) => acc + s.durationMs + (s.delayedMs ?? 0), 0),
    1
  )

  let cumulativeMs = 0
  return report.steps
    .map((step, index) => {
      let startOffsetMs = cumulativeMs
      if (step.startedAt && !Number.isNaN(reportStartMs)) {
        const parsedStepStart = Date.parse(step.startedAt)
        if (!Number.isNaN(parsedStepStart) && parsedStepStart >= reportStartMs) {
          startOffsetMs = parsedStepStart - reportStartMs
        }
      }
      cumulativeMs = Math.max(cumulativeMs + (step.delayedMs ?? 0) + step.durationMs, startOffsetMs + step.durationMs)

      const leftPct = Math.min(98, Math.max(0, (startOffsetMs / totalWindowMs) * 100))
      const widthPct = Math.min(100 - leftPct, Math.max(1.2, (step.durationMs / totalWindowMs) * 100))
      const iterTag = step.iterationIndex !== undefined ? `<span class="chip chip-muted">Row #${step.iterationIndex + 1}</span>` : ''
      const methodBadge = step.requestMethod
        ? `<span class="method-pill ${getMethodClass(step.requestMethod)}">${escapeHtml(step.requestMethod)}</span>`
        : ''

      return `<button type="button" class="timeline-row" data-jump-step="${index}">
        <div class="timeline-label">
          <span class="step-idx">${String(index + 1).padStart(2, '0')}</span>
          ${iterTag}
          ${methodBadge}
          <span class="timeline-name">${escapeHtml(step.requestName)}</span>
        </div>
        <div class="timeline-track">
          <div class="timeline-bar status-bg-${escapeHtml(step.status)}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%" title="${escapeHtml(step.requestName)} · ${formatDuration(step.durationMs)}"></div>
        </div>
        <div class="timeline-meta">
          <span class="mono">${escapeHtml(formatDuration(step.durationMs))}</span>
          <span class="badge status-${escapeHtml(step.status)}">${escapeHtml(step.status.toUpperCase())}</span>
        </div>
      </button>`
    })
    .join('\n')
}

function buildStepDetailPane(report: RunReport, step: StepReport, index: number, isActive: boolean): string {
  const iterData = getIterationData(report, step)
  const failedAssertions = step.assertions.filter((a) => !a.passed)
  const passedAssertionsCount = step.assertions.length - failedAssertions.length

  const methodBadge = step.requestMethod
    ? `<span class="method-pill ${getMethodClass(step.requestMethod)}">${escapeHtml(step.requestMethod)}</span>`
    : ''
  const httpBadge =
    step.response?.status !== undefined
      ? `<span class="http-pill ${getHttpStatusClass(step.response.status)}">HTTP ${step.response.status}</span>`
      : ''
  const iterBadge =
    step.iterationIndex !== undefined
      ? `<span class="chip chip-muted">Row #${step.iterationIndex + 1}</span>`
      : ''
  const attemptsBadge =
    step.attempts && step.attempts > 1
      ? `<span class="chip chip-info">${step.attempts} attempts</span>`
      : ''
  const delayBadge =
    step.delayedMs && step.delayedMs > 0
      ? `<span class="chip chip-muted">delay ${step.delayedMs} ms</span>`
      : ''

  const urlBar = step.requestUrl
    ? `<div class="url-bar">
        ${methodBadge}
        <code class="url-text">${escapeHtml(step.requestUrl)}</code>
        <button type="button" class="btn-mini" data-copy-text="${escapeHtml(step.requestUrl)}">Copy URL</button>
      </div>`
    : ''

  const iterDataHtml =
    iterData && Object.keys(iterData).length > 0
      ? `<div class="detail-section">
          <div class="section-head"><h4>Iteration Input Data</h4></div>
          <div class="kv-chips">
            ${Object.entries(iterData)
              .map(([k, v]) => `<span class="kv-chip"><code>${escapeHtml(k)}</code><span>=</span><code>${escapeHtml(v)}</code></span>`)
              .join('')}
          </div>
        </div>`
      : ''

  const errorLines = [
    step.error,
    step.historyError ? `History: ${step.historyError}` : undefined,
    ...failedAssertions.map(
      (a) =>
        `${a.message ?? a.assertionId} (actual: ${formatJsonValue(a.actual)}, expected: ${formatJsonValue(a.expected)})`
    )
  ].filter((x): x is string => Boolean(x))

  const errorPanel =
    errorLines.length > 0
      ? `<div class="error-box">
          <div class="error-box-title">Failure Details</div>
          <pre class="error-trace">${escapeHtml(errorLines.join('\n'))}</pre>
        </div>`
      : ''

  const assertionsHtml =
    step.assertions.length > 0
      ? `<div class="detail-section">
          <div class="section-head">
            <h4>Assertions</h4>
            <span class="chip ${failedAssertions.length > 0 ? 'chip-bad' : 'chip-ok'}">${passedAssertionsCount} / ${step.assertions.length} passed</span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr><th>Result</th><th>Assertion</th><th>Actual</th><th>Expected</th></tr>
              </thead>
              <tbody>
                ${step.assertions
                  .map(
                    (a) => `<tr class="${a.passed ? '' : 'row-fail'}">
                      <td><span class="badge ${a.passed ? 'status-passed' : 'status-failed'}">${a.passed ? 'PASS' : 'FAIL'}</span></td>
                      <td>${escapeHtml(a.message ?? a.assertionId)}</td>
                      <td><code class="cell-code">${escapeHtml(formatJsonValue(a.actual))}</code></td>
                      <td><code class="cell-code">${escapeHtml(formatJsonValue(a.expected))}</code></td>
                    </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>`
      : ''

  const extractionsHtml =
    step.extractions.length > 0
      ? `<div class="detail-section">
          <div class="section-head">
            <h4>Extracted Variables</h4>
            <span class="chip chip-muted">${step.extractions.length}</span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead>
                <tr><th>Status</th><th>Variable</th><th>Value</th></tr>
              </thead>
              <tbody>
                ${step.extractions
                  .map((e) => {
                    const displayVal = e.redacted
                      ? '••••••••'
                      : e.success
                        ? formatJsonValue(e.value)
                        : `MISS (${e.message ?? 'not found'})`
                    return `<tr class="${e.success ? '' : 'row-fail'}">
                      <td><span class="badge ${e.success ? 'status-passed' : 'status-failed'}">${e.success ? 'SET' : 'MISS'}</span></td>
                      <td><code>{{${escapeHtml(e.variable)}}}</code></td>
                      <td><code class="cell-code">${escapeHtml(displayVal)}</code></td>
                    </tr>`
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>`
      : ''

  let responseHtml = ''
  if (step.response) {
    const headerEntries = Object.entries(step.response.headers ?? {})
    const bodyInfo = inspectResponseBody(step.response)
    const hasImage = isSafeImageDataUrl(step.response.bodyDataUrl)

    const bodyContent =
      bodyInfo.raw.length > 0
        ? bodyInfo.isJson
          ? `<pre class="code-viewer is-active" data-body-view="pretty"><code>${highlightJsonHtml(bodyInfo.pretty)}</code></pre>
             <pre class="code-viewer" data-body-view="raw"><code>${escapeHtml(bodyInfo.raw)}</code></pre>`
          : `<pre class="code-viewer is-active" data-body-view="pretty"><code>${escapeHtml(bodyInfo.raw)}</code></pre>`
        : hasImage
          ? `<div class="empty-box">Binary image response captured (${escapeHtml(formatBytes(step.response.sizeBytes))}). Switch to the Image Preview tab to view it.</div>`
          : `<div class="empty-box">Empty response body.</div>`

    const headersContent =
      headerEntries.length > 0
        ? `<div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Header</th><th>Value</th></tr></thead>
              <tbody>
                ${headerEntries
                  .map(
                    ([k, v]) =>
                      `<tr><td><code class="header-key">${escapeHtml(k)}</code></td><td><code class="cell-code">${escapeHtml(v)}</code></td></tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>`
        : `<div class="empty-box">No response headers recorded.</div>`

    const imageTabBtn = hasImage
      ? `<button type="button" class="resp-tab" data-resp-tab="image">Image Preview</button>`
      : ''
    const imagePanel = hasImage
      ? `<div class="resp-panel" data-resp-panel="image">
          <div class="image-preview-wrap">
            <img src="${escapeHtml(step.response.bodyDataUrl!)}" alt="${escapeHtml(step.requestName)} response image" />
          </div>
        </div>`
      : ''

    const truncNotice = step.response.truncated
      ? `<div class="warn-banner">Response body preview was truncated at capture limit (total size: ${escapeHtml(formatBytes(step.response.sizeBytes))}).</div>`
      : ''

    const prettyRawToggle = bodyInfo.isJson
      ? `<div class="seg-toggle" role="group" aria-label="Body formatting">
          <button type="button" class="seg-btn is-active" data-format-btn="pretty">Pretty</button>
          <button type="button" class="seg-btn" data-format-btn="raw">Raw</button>
        </div>`
      : ''

    responseHtml = `<div class="detail-section response-section" data-response-box>
      <div class="section-head">
        <h4>Response Attachments</h4>
        <div class="section-meta">
          <span class="chip chip-muted">${escapeHtml(bodyInfo.label)}</span>
          <span class="chip chip-muted">${escapeHtml(formatBytes(step.response.sizeBytes))}</span>
          <span class="chip chip-muted">${escapeHtml(formatDuration(step.response.durationMs))}</span>
        </div>
      </div>
      <div class="resp-toolbar">
        <div class="resp-tabs" role="tablist">
          <button type="button" class="resp-tab is-active" data-resp-tab="body">Response Body</button>
          <button type="button" class="resp-tab" data-resp-tab="headers">Headers <span class="tab-count">${headerEntries.length}</span></button>
          ${imageTabBtn}
        </div>
        <div class="resp-actions">
          ${prettyRawToggle}
          <button type="button" class="btn-mini" data-wrap-toggle>Wrap</button>
          <button type="button" class="btn-mini" data-copy-body>Copy Body</button>
        </div>
      </div>
      ${truncNotice}
      <div class="resp-panel is-active" data-resp-panel="body">
        ${bodyContent}
      </div>
      <div class="resp-panel" data-resp-panel="headers">
        ${headersContent}
      </div>
      ${imagePanel}
    </div>`
  } else {
    responseHtml = `<div class="detail-section">
      <div class="section-head"><h4>Response</h4></div>
      <div class="empty-box">No HTTP response was recorded for this step (${escapeHtml(step.status)}).</div>
    </div>`
  }

  return `<article id="${getStepAnchorId(index)}" class="step-detail-pane ${isActive ? 'is-active' : ''}" data-step-pane="${index}" data-status="${escapeHtml(step.status)}">
    <header class="detail-header">
      <div class="detail-title-row">
        <span class="step-idx-lg">${String(index + 1).padStart(2, '0')}</span>
        <div class="detail-title-col">
          <div class="detail-title-line">
            ${iterBadge}
            <h3>${escapeHtml(step.requestName)}</h3>
          </div>
          <div class="detail-meta-row">
            <span class="badge status-${escapeHtml(step.status)}">${escapeHtml(step.status.toUpperCase())}</span>
            ${httpBadge}
            <span class="meta-item">Duration: <strong>${escapeHtml(formatDuration(step.durationMs))}</strong></span>
            ${step.response ? `<span class="meta-item">Size: <strong>${escapeHtml(formatBytes(step.response.sizeBytes))}</strong></span>` : ''}
            ${step.startedAt ? `<span class="meta-item">Started: <strong class="mono">${escapeHtml(step.startedAt)}</strong></span>` : ''}
            ${attemptsBadge}
            ${delayBadge}
          </div>
        </div>
      </div>
      ${urlBar}
    </header>
    ${iterDataHtml}
    ${errorPanel}
    ${assertionsHtml}
    ${extractionsHtml}
    ${responseHtml}
  </article>`
}

export function exportReportAsHtml(rawReport: RunReport): string {
  const report = normalizeReport(rawReport)
  const stats = computeReportStats(report)
  const firstFailedIndex = report.steps.findIndex((s) => s.status === 'failed')
  const defaultSelectedIndex = firstFailedIndex >= 0 ? firstFailedIndex : 0

  const donutSvg = buildDonutSvg(stats)
  const timelineHtml = buildTimelineRows(report)

  const failedSteps = report.steps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => step.status === 'failed')

  const highlightsHtml =
    failedSteps.length > 0
      ? `<div class="widget-card">
          <div class="widget-head">
            <h3>Failures (${failedSteps.length})</h3>
            <span class="chip chip-bad">Attention needed</span>
          </div>
          <div class="highlight-list">
            ${failedSteps
              .map(({ step, index }) => {
                const failedAssertion = step.assertions.find((a) => !a.passed)
                const reason = step.error ?? failedAssertion?.message ?? 'Step failed'
                return `<button type="button" class="highlight-item is-fail" data-jump-step="${index}">
                  <div class="highlight-top">
                    <span class="step-idx">${String(index + 1).padStart(2, '0')}</span>
                    <strong>${escapeHtml(step.requestName)}</strong>
                    ${step.response?.status !== undefined ? `<span class="http-pill ${getHttpStatusClass(step.response.status)}">${step.response.status}</span>` : ''}
                    <span class="mono highlight-dur">${escapeHtml(formatDuration(step.durationMs))}</span>
                  </div>
                  <p class="highlight-msg">${escapeHtml(reason)}</p>
                </button>`
              })
              .join('')}
          </div>
        </div>`
      : `<div class="widget-card">
          <div class="widget-head">
            <h3>Slowest Steps</h3>
            <span class="chip chip-ok">All clear</span>
          </div>
          <div class="highlight-list">
            ${[...report.steps.map((step, index) => ({ step, index }))]
              .sort((a, b) => b.step.durationMs - a.step.durationMs)
              .slice(0, 5)
              .map(
                ({ step, index }) => `<button type="button" class="highlight-item" data-jump-step="${index}">
                  <div class="highlight-top">
                    <span class="step-idx">${String(index + 1).padStart(2, '0')}</span>
                    <strong>${escapeHtml(step.requestName)}</strong>
                    ${step.response?.status !== undefined ? `<span class="http-pill ${getHttpStatusClass(step.response.status)}">${step.response.status}</span>` : ''}
                    <span class="mono highlight-dur">${escapeHtml(formatDuration(step.durationMs))}</span>
                  </div>
                </button>`
              )
              .join('')}
          </div>
        </div>`

  const iterationsCardHtml =
    report.iterations && report.iterations.length > 0
      ? `<div class="widget-card">
          <div class="widget-head">
            <h3>Data-Driven Iterations</h3>
            <span class="chip chip-muted">${stats.passedIterations} / ${stats.totalIterations} rows passed</span>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>Row</th><th>Status</th><th>Steps Passed</th><th>Duration</th><th>Input Variables</th></tr></thead>
              <tbody>
                ${report.iterations
                  .map((iter) => {
                    const iterSteps = iter.steps ?? []
                    const iterData = iter.data ?? {}
                    const passed = iterSteps.filter((s) => s.status === 'passed').length
                    const chips = Object.entries(iterData)
                      .map(([k, v]) => `<span class="kv-chip"><code>${escapeHtml(k)}</code><span>=</span><code>${escapeHtml(v)}</code></span>`)
                      .join('')
                    return `<tr>
                      <td><strong>Row #${iter.index + 1}</strong></td>
                      <td><span class="badge status-${escapeHtml(iter.status)}">${escapeHtml(iter.status.toUpperCase())}</span></td>
                      <td class="mono">${passed} / ${iterSteps.length}</td>
                      <td class="mono">${escapeHtml(formatDuration(iter.durationMs))}</td>
                      <td><div class="kv-chips">${chips || '—'}</div></td>
                    </tr>`
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>`
      : ''

  const overviewRowsHtml = report.steps
    .map((step, index) => {
      const iterTag = step.iterationIndex !== undefined ? `<span class="chip chip-muted">Row #${step.iterationIndex + 1}</span> ` : ''
      const methodPill = step.requestMethod
        ? `<span class="method-pill ${getMethodClass(step.requestMethod)}">${escapeHtml(step.requestMethod)}</span>`
        : ''
      const httpPill =
        step.response?.status !== undefined
          ? `<span class="http-pill ${getHttpStatusClass(step.response.status)}">${step.response.status}</span>`
          : '<span class="muted">—</span>'
      const passedA = step.assertions.filter((a) => a.passed).length
      const assertCell =
        step.assertions.length > 0
          ? `<span class="mono ${passedA < step.assertions.length ? 'text-bad' : 'text-ok'}">${passedA}/${step.assertions.length}</span>`
          : '<span class="muted">—</span>'
      const sizeCell = step.response ? escapeHtml(formatBytes(step.response.sizeBytes)) : '—'

      return `<tr class="clickable-row" data-jump-step="${index}">
        <td class="mono muted">${index + 1}</td>
        <td>${iterTag}<strong>${escapeHtml(step.requestName)}</strong>${step.error ? `<div class="row-err-sub">${escapeHtml(step.error)}</div>` : ''}</td>
        <td>${methodPill}${step.requestUrl ? ` <code class="url-inline">${escapeHtml(step.requestUrl)}</code>` : ''}</td>
        <td>${httpPill}</td>
        <td>${assertCell}</td>
        <td class="mono">${escapeHtml(formatDuration(step.durationMs))}</td>
        <td class="mono muted">${sizeCell}</td>
        <td><span class="badge status-${escapeHtml(step.status)}">${escapeHtml(step.status.toUpperCase())}</span></td>
      </tr>`
    })
    .join('\n')

  let lastIterSeen: number | undefined
  const masterListHtml = report.steps
    .map((step, index) => {
      let groupDivider = ''
      if (step.iterationIndex !== undefined && step.iterationIndex !== lastIterSeen) {
        lastIterSeen = step.iterationIndex
        groupDivider = `<div class="master-group-label">Data Row #${step.iterationIndex + 1}</div>`
      }
      const isSelected = index === defaultSelectedIndex
      const searchBlob = [
        step.requestName,
        step.requestMethod ?? '',
        step.requestUrl ?? '',
        step.status,
        step.response?.status !== undefined ? String(step.response.status) : '',
        step.error ?? '',
        step.response?.bodyPreview?.slice(0, 4000) ?? ''
      ]
        .join(' ')
        .toLowerCase()

      const passedA = step.assertions.filter((a) => a.passed).length
      const assertTag =
        step.assertions.length > 0
          ? `<span class="master-assert ${passedA < step.assertions.length ? 'text-bad' : 'text-ok'}">${passedA}/${step.assertions.length} checks</span>`
          : ''

      return `${groupDivider}<button type="button" class="master-item ${isSelected ? 'is-active' : ''}" data-select-step="${index}" data-status="${escapeHtml(step.status)}" data-search="${escapeHtml(searchBlob)}">
        <span class="status-bar status-bg-${escapeHtml(step.status)}"></span>
        <div class="master-body">
          <div class="master-top">
            <span class="step-idx">${String(index + 1).padStart(2, '0')}</span>
            <strong class="master-name">${escapeHtml(step.requestName)}</strong>
            <span class="mono master-dur">${escapeHtml(formatDuration(step.durationMs))}</span>
          </div>
          <div class="master-bottom">
            ${step.requestMethod ? `<span class="method-pill ${getMethodClass(step.requestMethod)}">${escapeHtml(step.requestMethod)}</span>` : ''}
            ${step.response?.status !== undefined ? `<span class="http-pill ${getHttpStatusClass(step.response.status)}">${step.response.status}</span>` : ''}
            ${assertTag}
            <span class="badge-mini status-${escapeHtml(step.status)}">${escapeHtml(step.status)}</span>
          </div>
        </div>
      </button>`
    })
    .join('\n')

  const detailPanesHtml = report.steps
    .map((step, index) => buildStepDetailPane(report, step, index, index === defaultSelectedIndex))
    .join('\n')

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Perseid Report — ${escapeHtml(report.sequenceName)}</title>
<style>
  :root, :root[data-theme="dark"] {
    --bg: #0e1117;
    --surface: #151a23;
    --surface-2: #1c222e;
    --surface-3: #232b3a;
    --input: #0c0f15;
    --ink: #eef2f8;
    --ink-2: #c5cfdf;
    --muted: #8a97ae;
    --rule: #273041;
    --rule-2: #38445c;
    --accent: #6b8afd;
    --accent-soft: rgba(107, 138, 253, 0.16);
    --ok: #4cc38a;
    --ok-soft: rgba(76, 195, 138, 0.14);
    --bad: #f26d6d;
    --bad-soft: rgba(242, 109, 109, 0.15);
    --warn: #eab308;
    --warn-soft: rgba(234, 179, 8, 0.15);
    --info: #60a5fa;
    --info-soft: rgba(96, 165, 250, 0.15);
    --cancel: #94a3b8;
    --cancel-soft: rgba(148, 163, 184, 0.16);
    --tok-key: #93c5fd;
    --tok-str: #86efac;
    --tok-num: #fcd34d;
    --tok-bool: #f9a8d4;
    --tok-null: #94a3b8;
    --shadow: 0 6px 24px rgba(0, 0, 0, 0.3);
  }
  :root[data-theme="light"] {
    --bg: #f4f6fa;
    --surface: #ffffff;
    --surface-2: #f8fafc;
    --surface-3: #eef2f7;
    --input: #ffffff;
    --ink: #111827;
    --ink-2: #334155;
    --muted: #64748b;
    --rule: #e2e8f0;
    --rule-2: #cbd5e1;
    --accent: #4f46e5;
    --accent-soft: rgba(79, 70, 229, 0.1);
    --ok: #16a34a;
    --ok-soft: rgba(22, 163, 74, 0.12);
    --bad: #dc2626;
    --bad-soft: rgba(220, 38, 38, 0.11);
    --warn: #ca8a04;
    --warn-soft: rgba(202, 138, 4, 0.13);
    --info: #2563eb;
    --info-soft: rgba(37, 99, 235, 0.11);
    --cancel: #64748b;
    --cancel-soft: rgba(100, 116, 139, 0.13);
    --tok-key: #1d4ed8;
    --tok-str: #15803d;
    --tok-num: #b45309;
    --tok-bool: #be185d;
    --tok-null: #64748b;
    --shadow: 0 4px 16px rgba(15, 23, 42, 0.06);
  }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    font-family: Inter, "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: var(--bg);
    color: var(--ink);
    font-size: 13px;
    line-height: 1.5;
  }
  code, pre, .mono {
    font-family: "JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace, monospace;
  }
  .app-shell {
    display: grid;
    grid-template-columns: 236px minmax(0, 1fr);
    min-height: 100vh;
  }
  .sidebar {
    background: var(--surface);
    border-right: 1px solid var(--rule);
    padding: 20px 14px;
    display: flex;
    flex-direction: column;
    gap: 20px;
    position: sticky;
    top: 0;
    height: 100vh;
    overflow-y: auto;
  }
  .brand {
    padding: 4px 8px 12px;
    border-bottom: 1px solid var(--rule);
  }
  .brand-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 8px;
  }
  .brand-logo {
    font-weight: 800;
    font-size: 13px;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--accent);
  }
  .brand-title {
    margin: 0;
    font-size: 15px;
    font-weight: 700;
    line-height: 1.3;
    word-break: break-word;
  }
  .brand-sub {
    margin: 4px 0 0;
    font-size: 11px;
    color: var(--muted);
  }
  .nav-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .nav-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    padding: 9px 11px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
    text-align: left;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
  }
  .nav-btn:hover { background: var(--surface-2); color: var(--ink); }
  .nav-btn.is-active {
    background: var(--accent-soft);
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 35%, transparent);
  }
  .nav-count {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--surface-3);
    color: var(--muted);
  }
  .nav-btn.is-active .nav-count {
    background: var(--accent);
    color: #fff;
  }
  .sidebar-footer {
    margin-top: auto;
    padding-top: 14px;
    border-top: 1px solid var(--rule);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .sidebar-actions {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px;
  }
  .sidebar-meta {
    font-size: 11px;
    color: var(--muted);
    word-break: break-all;
  }
  .main-content {
    padding: 24px 28px 40px;
    min-width: 0;
  }
  .view-panel { display: none; }
  .view-panel.is-active { display: block; }
  .page-header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 20px;
  }
  .page-header h1 {
    margin: 0 0 6px;
    font-size: 22px;
    letter-spacing: -0.02em;
  }
  .header-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 12px;
    color: var(--muted);
    font-size: 12px;
  }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }
  .kpi-card {
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    padding: 14px 16px;
  }
  .kpi-label {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    margin-bottom: 6px;
  }
  .kpi-value {
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.15;
  }
  .kpi-sub {
    margin-top: 6px;
    font-size: 12px;
    color: var(--muted);
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .widgets-grid {
    display: grid;
    grid-template-columns: minmax(280px, 1fr) minmax(300px, 1.35fr);
    gap: 16px;
    margin-bottom: 18px;
  }
  .widget-card {
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    padding: 16px 18px;
    margin-bottom: 16px;
  }
  .widgets-grid .widget-card { margin-bottom: 0; }
  .widget-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 14px;
  }
  .widget-head h3 { margin: 0; font-size: 14px; font-weight: 700; }
  .donut-wrap {
    display: flex;
    align-items: center;
    gap: 20px;
    flex-wrap: wrap;
  }
  .donut-svg { width: 140px; height: 140px; flex-shrink: 0; }
  .donut-pct { font-size: 24px; font-weight: 800; fill: var(--ink); }
  .donut-sub { font-size: 10px; font-weight: 700; letter-spacing: 0.08em; fill: var(--muted); }
  .legend-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 1;
    min-width: 150px;
  }
  .legend-btn {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid transparent;
    background: var(--surface-2);
    color: var(--ink);
    font: inherit;
    cursor: pointer;
  }
  .legend-btn:hover { border-color: var(--rule-2); }
  .legend-left { display: flex; align-items: center; gap: 8px; }
  .dot { width: 9px; height: 9px; border-radius: 999px; display: inline-block; flex-shrink: 0; }
  .status-bg-passed { background: var(--ok); }
  .status-bg-failed { background: var(--bad); }
  .status-bg-skipped { background: var(--warn); }
  .status-bg-cancelled { background: var(--cancel); }
  .highlight-list { display: flex; flex-direction: column; gap: 8px; }
  .highlight-item {
    width: 100%;
    text-align: left;
    background: var(--surface-2);
    border: 1px solid var(--rule);
    border-radius: 6px;
    padding: 10px 12px;
    color: var(--ink);
    font: inherit;
    cursor: pointer;
  }
  .highlight-item:hover { border-color: var(--accent); }
  .highlight-item.is-fail { border-left: 3px solid var(--bad); }
  .highlight-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .highlight-dur { margin-left: auto; color: var(--muted); font-size: 12px; }
  .highlight-msg { margin: 5px 0 0; font-size: 12px; color: var(--bad); }
  .badge, .badge-mini {
    display: inline-flex;
    align-items: center;
    border-radius: 999px;
    font-weight: 700;
    letter-spacing: 0.03em;
    white-space: nowrap;
  }
  .badge { padding: 3px 9px; font-size: 11px; }
  .badge-mini { padding: 1px 7px; font-size: 10px; text-transform: uppercase; }
  .status-passed { background: var(--ok-soft); color: var(--ok); }
  .status-failed { background: var(--bad-soft); color: var(--bad); }
  .status-skipped { background: var(--warn-soft); color: var(--warn); }
  .status-cancelled { background: var(--cancel-soft); color: var(--cancel); }
  .method-pill, .http-pill, .chip {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 4px;
    font-size: 11px;
    font-weight: 700;
    font-family: "JetBrains Mono", Consolas, monospace;
    white-space: nowrap;
  }
  .method-get { background: var(--ok-soft); color: var(--ok); }
  .method-post { background: var(--info-soft); color: var(--info); }
  .method-put { background: var(--warn-soft); color: var(--warn); }
  .method-patch { background: rgba(192, 132, 252, 0.16); color: #c084fc; }
  .method-delete { background: var(--bad-soft); color: var(--bad); }
  .method-other { background: var(--surface-3); color: var(--ink-2); }
  .http-2xx { background: var(--ok-soft); color: var(--ok); }
  .http-3xx { background: var(--info-soft); color: var(--info); }
  .http-4xx { background: var(--warn-soft); color: var(--warn); }
  .http-5xx { background: var(--bad-soft); color: var(--bad); }
  .http-none { background: var(--surface-3); color: var(--muted); }
  .chip { font-family: inherit; font-weight: 600; border-radius: 999px; }
  .chip-muted { background: var(--surface-3); color: var(--ink-2); }
  .chip-ok { background: var(--ok-soft); color: var(--ok); }
  .chip-bad { background: var(--bad-soft); color: var(--bad); }
  .chip-info { background: var(--info-soft); color: var(--info); }
  .text-ok { color: var(--ok); }
  .text-bad { color: var(--bad); }
  .muted { color: var(--muted); }
  .table-wrap { overflow-x: auto; }
  .data-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.5px;
  }
  .data-table th, .data-table td {
    text-align: left;
    padding: 9px 10px;
    border-bottom: 1px solid var(--rule);
    vertical-align: top;
  }
  .data-table th {
    color: var(--muted);
    font-weight: 600;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    background: var(--surface-2);
  }
  .clickable-row { cursor: pointer; }
  .clickable-row:hover td { background: var(--surface-2); }
  .row-fail td { background: color-mix(in srgb, var(--bad-soft) 45%, transparent); }
  .row-err-sub { font-size: 11.5px; color: var(--bad); margin-top: 2px; }
  .url-inline {
    font-size: 11.5px;
    color: var(--muted);
    word-break: break-all;
  }
  .cell-code {
    font-size: 11.5px;
    word-break: break-word;
    white-space: pre-wrap;
  }
  .header-key { font-size: 11.5px; color: var(--tok-key); white-space: nowrap; }
  .step-idx {
    font-family: "JetBrains Mono", Consolas, monospace;
    font-size: 11px;
    color: var(--muted);
    min-width: 22px;
  }
  .step-idx-lg {
    font-family: "JetBrains Mono", Consolas, monospace;
    font-size: 13px;
    font-weight: 700;
    background: var(--surface-3);
    color: var(--ink-2);
    border-radius: 6px;
    padding: 5px 9px;
    flex-shrink: 0;
  }
  /* Steps Master-Detail View */
  .steps-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
  }
  .filter-pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .filter-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border-radius: 999px;
    border: 1px solid var(--rule);
    background: var(--surface);
    color: var(--ink-2);
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .filter-btn:hover { border-color: var(--rule-2); color: var(--ink); }
  .filter-btn.is-active {
    background: var(--accent-soft);
    border-color: var(--accent);
    color: var(--accent);
  }
  .search-input {
    min-width: 240px;
    flex: 0 1 320px;
    padding: 7px 11px;
    border-radius: 6px;
    border: 1px solid var(--rule);
    background: var(--input);
    color: var(--ink);
    font: inherit;
  }
  .search-input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  .master-detail {
    display: grid;
    grid-template-columns: 330px minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }
  .master-list {
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    overflow: hidden;
    max-height: calc(100vh - 140px);
    overflow-y: auto;
    position: sticky;
    top: 20px;
  }
  .master-group-label {
    padding: 7px 12px;
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted);
    background: var(--surface-2);
    border-bottom: 1px solid var(--rule);
  }
  .master-item {
    display: flex;
    width: 100%;
    padding: 0;
    border: 0;
    border-bottom: 1px solid var(--rule);
    background: transparent;
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .master-item:last-child { border-bottom: 0; }
  .master-item:hover { background: var(--surface-2); }
  .master-item.is-active { background: var(--accent-soft); }
  .master-item.is-hidden { display: none; }
  .status-bar { width: 4px; flex-shrink: 0; }
  .master-body { flex: 1; min-width: 0; padding: 10px 12px; }
  .master-top { display: flex; align-items: center; gap: 6px; margin-bottom: 5px; }
  .master-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
  .master-dur { font-size: 11px; color: var(--muted); flex-shrink: 0; }
  .master-bottom { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .master-assert { font-size: 11px; font-weight: 600; }
  .master-empty { display: none; padding: 20px 14px; text-align: center; color: var(--muted); }
  .master-empty.is-visible { display: block; }
  .detail-container { min-width: 0; }
  .step-detail-pane {
    display: none;
    background: var(--surface);
    border: 1px solid var(--rule);
    border-radius: 8px;
    padding: 20px;
    box-shadow: var(--shadow);
  }
  .step-detail-pane.is-active { display: block; }
  .detail-header {
    padding-bottom: 14px;
    border-bottom: 1px solid var(--rule);
    margin-bottom: 16px;
  }
  .detail-title-row { display: flex; align-items: flex-start; gap: 12px; }
  .detail-title-col { flex: 1; min-width: 0; }
  .detail-title-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .detail-title-line h3 { margin: 0; font-size: 18px; letter-spacing: -0.01em; }
  .detail-meta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px 12px;
    margin-top: 8px;
    font-size: 12px;
    color: var(--muted);
  }
  .meta-item strong { color: var(--ink-2); }
  .url-bar {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    padding: 8px 10px;
    background: var(--surface-2);
    border: 1px solid var(--rule);
    border-radius: 6px;
  }
  .url-text {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    color: var(--ink-2);
    word-break: break-all;
  }
  .detail-section { margin-top: 18px; }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .section-head h4 {
    margin: 0;
    font-size: 13px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted);
  }
  .section-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .kv-chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .kv-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 8px;
    border-radius: 4px;
    background: var(--surface-2);
    border: 1px solid var(--rule);
    font-size: 11.5px;
  }
  .error-box {
    margin-top: 14px;
    background: var(--bad-soft);
    border: 1px solid color-mix(in srgb, var(--bad) 40%, transparent);
    border-left: 3px solid var(--bad);
    border-radius: 6px;
    padding: 12px 14px;
  }
  .error-box-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--bad);
    margin-bottom: 6px;
  }
  .error-trace {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 12px;
    color: var(--ink);
  }
  .warn-banner {
    margin-bottom: 10px;
    padding: 8px 12px;
    border-radius: 6px;
    background: var(--warn-soft);
    color: var(--warn);
    font-size: 12px;
    font-weight: 600;
  }
  .resp-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    border-bottom: 1px solid var(--rule);
    padding-bottom: 8px;
    margin-bottom: 10px;
  }
  .resp-tabs { display: flex; align-items: center; gap: 4px; }
  .resp-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 11px;
    border: 1px solid transparent;
    border-radius: 6px;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .resp-tab:hover { color: var(--ink); background: var(--surface-2); }
  .resp-tab.is-active {
    color: var(--accent);
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 30%, transparent);
  }
  .tab-count {
    font-size: 10.5px;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--surface-3);
    color: var(--ink-2);
  }
  .resp-actions { display: flex; align-items: center; gap: 6px; }
  .seg-toggle {
    display: inline-flex;
    border: 1px solid var(--rule);
    border-radius: 5px;
    overflow: hidden;
  }
  .seg-btn {
    padding: 4px 9px;
    border: 0;
    background: var(--surface-2);
    color: var(--muted);
    font: inherit;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .seg-btn.is-active { background: var(--accent); color: #fff; }
  .btn-mini {
    padding: 5px 10px;
    border-radius: 5px;
    border: 1px solid var(--rule);
    background: var(--surface-2);
    color: var(--ink-2);
    font: inherit;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .btn-mini:hover { border-color: var(--rule-2); color: var(--ink); }
  .btn-mini.is-active { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
  .resp-panel { display: none; }
  .resp-panel.is-active { display: block; }
  .code-viewer {
    display: none;
    margin: 0;
    padding: 14px;
    background: var(--input);
    border: 1px solid var(--rule);
    border-radius: 6px;
    font-size: 12px;
    line-height: 1.55;
    overflow: auto;
    max-height: 520px;
    color: var(--ink-2);
  }
  .code-viewer.is-active { display: block; }
  .code-viewer.is-wrapped { white-space: pre-wrap; word-break: break-word; }
  .tok-key { color: var(--tok-key); }
  .tok-str { color: var(--tok-str); }
  .tok-num { color: var(--tok-num); }
  .tok-bool { color: var(--tok-bool); font-weight: 600; }
  .tok-null { color: var(--tok-null); font-style: italic; }
  .empty-box {
    padding: 16px;
    text-align: center;
    color: var(--muted);
    background: var(--surface-2);
    border: 1px dashed var(--rule);
    border-radius: 6px;
    font-size: 12.5px;
  }
  .image-preview-wrap {
    padding: 16px;
    background: var(--input);
    border: 1px solid var(--rule);
    border-radius: 6px;
    text-align: center;
  }
  .image-preview-wrap img {
    max-width: 100%;
    max-height: 440px;
    border-radius: 4px;
  }
  /* Timeline View */
  .timeline-list { display: flex; flex-direction: column; gap: 8px; }
  .timeline-row {
    display: grid;
    grid-template-columns: minmax(200px, 280px) minmax(160px, 1fr) 150px;
    align-items: center;
    gap: 14px;
    width: 100%;
    padding: 10px 12px;
    border: 1px solid var(--rule);
    border-radius: 6px;
    background: var(--surface-2);
    color: var(--ink);
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .timeline-row:hover { border-color: var(--accent); }
  .timeline-label { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .timeline-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .timeline-track {
    position: relative;
    height: 16px;
    border-radius: 999px;
    background: var(--surface-3);
    overflow: hidden;
  }
  .timeline-bar {
    position: absolute;
    top: 2px;
    bottom: 2px;
    border-radius: 999px;
    min-width: 6px;
  }
  .timeline-meta { display: flex; align-items: center; justify-content: flex-end; gap: 8px; font-size: 12px; }
  @media (max-width: 980px) {
    .app-shell { grid-template-columns: 1fr; }
    .sidebar { position: static; height: auto; border-right: 0; border-bottom: 1px solid var(--rule); }
    .nav-list { flex-direction: row; flex-wrap: wrap; }
    .nav-btn { width: auto; }
    .widgets-grid { grid-template-columns: 1fr; }
    .master-detail { grid-template-columns: 1fr; }
    .master-list { position: static; max-height: 300px; }
    .timeline-row { grid-template-columns: 1fr; gap: 8px; }
  }
  @media print {
    :root, :root[data-theme="dark"] {
      --bg: #fff; --surface: #fff; --surface-2: #f8fafc; --surface-3: #f1f5f9;
      --input: #f8fafc; --ink: #111; --ink-2: #333; --muted: #555;
      --rule: #ddd; --rule-2: #ccc; --shadow: none;
    }
    .sidebar, .steps-toolbar, .master-list, .resp-toolbar, .btn-mini { display: none !important; }
    .app-shell { display: block; }
    .main-content { padding: 0; }
    .view-panel { display: block !important; margin-bottom: 24px; }
    #view-timeline { display: none !important; }
    .master-detail { display: block; }
    .step-detail-pane { display: block !important; break-inside: avoid; margin-bottom: 16px; box-shadow: none; }
    .resp-panel { display: block !important; margin-top: 10px; }
    .code-viewer { max-height: none; white-space: pre-wrap; word-break: break-word; }
    .code-viewer[data-body-view="raw"] { display: none !important; }
  }
</style>
</head>
<body>
<div class="app-shell">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-row">
        <span class="brand-logo">Perseid</span>
        <span class="badge status-${escapeHtml(report.status)}">${escapeHtml(report.status.toUpperCase())}</span>
      </div>
      <h2 class="brand-title">${escapeHtml(report.sequenceName)}</h2>
      <p class="brand-sub">Sequence Test Report</p>
    </div>
    <nav class="nav-list" aria-label="Report sections">
      <button type="button" class="nav-btn is-active" data-nav="overview">
        <span>Overview</span>
        <span class="nav-count">${escapeHtml(formatPercent(stats.passedSteps, stats.totalSteps))}</span>
      </button>
      <button type="button" class="nav-btn" data-nav="steps">
        <span>Steps</span>
        <span class="nav-count">${stats.totalSteps}</span>
      </button>
      <button type="button" class="nav-btn" data-nav="timeline">
        <span>Timeline</span>
        <span class="nav-count">${escapeHtml(formatDuration(report.durationMs))}</span>
      </button>
    </nav>
    <div class="sidebar-footer">
      <div class="sidebar-actions">
        <button type="button" class="btn-mini" id="theme-toggle">Light Mode</button>
        <button type="button" class="btn-mini" id="print-btn">Print / PDF</button>
      </div>
      <div class="sidebar-meta">
        <div>Run: <code>${escapeHtml(report.id)}</code></div>
        <div>Started: ${escapeHtml(report.startedAt)}</div>
      </div>
    </div>
  </aside>

  <main class="main-content">
    <section id="view-overview" class="view-panel is-active">
      <header class="page-header">
        <div>
          <h1>${escapeHtml(report.sequenceName)}</h1>
          <div class="header-meta">
            <span>Started: <strong class="mono">${escapeHtml(report.startedAt)}</strong></span>
            <span>Finished: <strong class="mono">${escapeHtml(report.finishedAt)}</strong></span>
            <span>Duration: <strong class="mono">${escapeHtml(formatDuration(report.durationMs))}</strong></span>
          </div>
        </div>
        <span class="badge status-${escapeHtml(report.status)}">${escapeHtml(report.status.toUpperCase())}</span>
      </header>

      ${report.error ? `<div class="error-box" style="margin-bottom:16px"><div class="error-box-title">Run Error</div><pre class="error-trace">${escapeHtml(report.error)}</pre></div>` : ''}
      ${report.persistenceError ? `<div class="warn-banner">Report persistence warning: ${escapeHtml(report.persistenceError)}</div>` : ''}

      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">Pass Rate</div>
          <div class="kpi-value ${stats.failedSteps > 0 ? 'text-bad' : 'text-ok'}">${escapeHtml(formatPercent(stats.passedSteps, stats.totalSteps))}</div>
          <div class="kpi-sub"><span>${stats.passedSteps} of ${stats.totalSteps} steps passed</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Steps Breakdown</div>
          <div class="kpi-value">${stats.totalSteps}</div>
          <div class="kpi-sub">
            <span class="text-ok">${stats.passedSteps} passed</span>
            <span class="${stats.failedSteps > 0 ? 'text-bad' : ''}">${stats.failedSteps} failed</span>
            <span>${stats.skippedSteps + stats.cancelledSteps} skipped</span>
          </div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Assertions</div>
          <div class="kpi-value ${stats.failedAssertions > 0 ? 'text-bad' : ''}">${stats.passedAssertions} / ${stats.totalAssertions}</div>
          <div class="kpi-sub"><span>${stats.totalAssertions > 0 ? `${formatPercent(stats.passedAssertions, stats.totalAssertions)} passed` : 'No assertions configured'}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Total Duration</div>
          <div class="kpi-value mono">${escapeHtml(formatDuration(report.durationMs))}</div>
          <div class="kpi-sub"><span>Avg step: ${escapeHtml(formatDuration(stats.avgStepDurationMs))}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Response Payload</div>
          <div class="kpi-value mono">${escapeHtml(formatBytes(stats.totalResponseBytes))}</div>
          <div class="kpi-sub"><span>Total captured bytes</span></div>
        </div>
      </div>

      <div class="widgets-grid">
        <div class="widget-card">
          <div class="widget-head">
            <h3>Execution Summary</h3>
            <span class="chip chip-muted">${stats.totalSteps} steps</span>
          </div>
          <div class="donut-wrap">
            ${donutSvg}
            <div class="legend-list">
              <button type="button" class="legend-btn" data-filter-jump="passed">
                <span class="legend-left"><span class="dot status-bg-passed"></span>Passed</span>
                <strong class="mono">${stats.passedSteps} (${escapeHtml(formatPercent(stats.passedSteps, stats.totalSteps))})</strong>
              </button>
              <button type="button" class="legend-btn" data-filter-jump="failed">
                <span class="legend-left"><span class="dot status-bg-failed"></span>Failed</span>
                <strong class="mono">${stats.failedSteps} (${escapeHtml(formatPercent(stats.failedSteps, stats.totalSteps))})</strong>
              </button>
              <button type="button" class="legend-btn" data-filter-jump="skipped">
                <span class="legend-left"><span class="dot status-bg-skipped"></span>Skipped</span>
                <strong class="mono">${stats.skippedSteps} (${escapeHtml(formatPercent(stats.skippedSteps, stats.totalSteps))})</strong>
              </button>
              <button type="button" class="legend-btn" data-filter-jump="cancelled">
                <span class="legend-left"><span class="dot status-bg-cancelled"></span>Cancelled</span>
                <strong class="mono">${stats.cancelledSteps} (${escapeHtml(formatPercent(stats.cancelledSteps, stats.totalSteps))})</strong>
              </button>
            </div>
          </div>
        </div>
        ${highlightsHtml}
      </div>

      ${iterationsCardHtml}

      <div class="widget-card">
        <div class="widget-head">
          <h3>Steps Summary</h3>
          <span class="muted">Click any step to inspect full request, assertions, headers &amp; response body</span>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>#</th><th>Step</th><th>Request</th><th>HTTP</th><th>Assertions</th><th>Duration</th><th>Size</th><th>Status</th></tr>
            </thead>
            <tbody>
              ${overviewRowsHtml}
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <section id="view-steps" class="view-panel">
      <div class="steps-toolbar">
        <div class="filter-pills" role="group" aria-label="Filter steps by status">
          <button type="button" class="filter-btn is-active" data-status-filter="all">All (${stats.totalSteps})</button>
          <button type="button" class="filter-btn" data-status-filter="passed"><span class="dot status-bg-passed"></span>Passed (${stats.passedSteps})</button>
          <button type="button" class="filter-btn" data-status-filter="failed"><span class="dot status-bg-failed"></span>Failed (${stats.failedSteps})</button>
          <button type="button" class="filter-btn" data-status-filter="skipped"><span class="dot status-bg-skipped"></span>Skipped (${stats.skippedSteps})</button>
          <button type="button" class="filter-btn" data-status-filter="cancelled"><span class="dot status-bg-cancelled"></span>Cancelled (${stats.cancelledSteps})</button>
        </div>
        <input type="search" id="step-search" class="search-input" placeholder="Search step, URL, status, error, response…" aria-label="Search steps" />
      </div>

      <div class="master-detail">
        <div class="master-list" id="master-list">
          ${masterListHtml}
          <div class="master-empty" id="master-empty">No steps match the current filter.</div>
        </div>
        <div class="detail-container" id="detail-container">
          ${detailPanesHtml || '<div class="empty-box">No steps in this run report.</div>'}
        </div>
      </div>
    </section>

    <section id="view-timeline" class="view-panel">
      <div class="widget-card">
        <div class="widget-head">
          <h3>Execution Timeline</h3>
          <span class="muted">Total duration: <strong class="mono">${escapeHtml(formatDuration(report.durationMs))}</strong> · Click a bar to inspect step details</span>
        </div>
        <div class="timeline-list">
          ${timelineHtml || '<div class="empty-box">No timeline entries available.</div>'}
        </div>
      </div>
    </section>
  </main>
</div>

<script>
(function () {
  var activeFilter = 'all';
  var navButtons = document.querySelectorAll('[data-nav]');
  var viewPanels = document.querySelectorAll('.view-panel');
  var masterItems = document.querySelectorAll('[data-select-step]');
  var detailPanes = document.querySelectorAll('[data-step-pane]');
  var filterButtons = document.querySelectorAll('[data-status-filter]');
  var searchInput = document.getElementById('step-search');
  var masterEmpty = document.getElementById('master-empty');

  function setView(name) {
    navButtons.forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-nav') === name);
    });
    viewPanels.forEach(function (panel) {
      panel.classList.toggle('is-active', panel.id === 'view-' + name);
    });
  }

  function selectStep(index) {
    var idxStr = String(index);
    masterItems.forEach(function (item) {
      item.classList.toggle('is-active', item.getAttribute('data-select-step') === idxStr);
    });
    detailPanes.forEach(function (pane) {
      pane.classList.toggle('is-active', pane.getAttribute('data-step-pane') === idxStr);
    });
  }

  function applyFilters() {
    var query = (searchInput ? searchInput.value : '').trim().toLowerCase();
    var visibleCount = 0;
    var firstVisibleIndex = null;
    var currentActiveVisible = false;

    masterItems.forEach(function (item) {
      var status = item.getAttribute('data-status') || '';
      var haystack = item.getAttribute('data-search') || '';
      var matchStatus = activeFilter === 'all' || status === activeFilter;
      var matchQuery = !query || haystack.indexOf(query) !== -1;
      var visible = matchStatus && matchQuery;
      item.classList.toggle('is-hidden', !visible);
      if (visible) {
        visibleCount += 1;
        if (firstVisibleIndex === null) firstVisibleIndex = item.getAttribute('data-select-step');
        if (item.classList.contains('is-active')) currentActiveVisible = true;
      }
    });

    if (masterEmpty) masterEmpty.classList.toggle('is-visible', visibleCount === 0);
    if (!currentActiveVisible && firstVisibleIndex !== null) {
      selectStep(firstVisibleIndex);
    }
  }

  function setStatusFilter(status) {
    activeFilter = status;
    filterButtons.forEach(function (btn) {
      btn.classList.toggle('is-active', btn.getAttribute('data-status-filter') === status);
    });
    applyFilters();
  }

  navButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setView(btn.getAttribute('data-nav'));
    });
  });

  masterItems.forEach(function (item) {
    item.addEventListener('click', function () {
      selectStep(item.getAttribute('data-select-step'));
    });
  });

  document.querySelectorAll('[data-jump-step]').forEach(function (el) {
    el.addEventListener('click', function () {
      var idx = el.getAttribute('data-jump-step');
      setStatusFilter('all');
      if (searchInput) searchInput.value = '';
      applyFilters();
      selectStep(idx);
      setView('steps');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  document.querySelectorAll('[data-filter-jump]').forEach(function (el) {
    el.addEventListener('click', function () {
      var status = el.getAttribute('data-filter-jump') || 'all';
      setView('steps');
      setStatusFilter(status);
    });
  });

  filterButtons.forEach(function (btn) {
    btn.addEventListener('click', function () {
      setStatusFilter(btn.getAttribute('data-status-filter') || 'all');
    });
  });

  if (searchInput) {
    searchInput.addEventListener('input', applyFilters);
  }

  document.querySelectorAll('[data-response-box]').forEach(function (box) {
    var tabs = box.querySelectorAll('[data-resp-tab]');
    var panels = box.querySelectorAll('[data-resp-panel]');
    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () {
        var target = tab.getAttribute('data-resp-tab');
        tabs.forEach(function (t) { t.classList.toggle('is-active', t === tab); });
        panels.forEach(function (p) { p.classList.toggle('is-active', p.getAttribute('data-resp-panel') === target); });
      });
    });

    var formatBtns = box.querySelectorAll('[data-format-btn]');
    var codeViews = box.querySelectorAll('[data-body-view]');
    formatBtns.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var mode = btn.getAttribute('data-format-btn');
        formatBtns.forEach(function (b) { b.classList.toggle('is-active', b === btn); });
        codeViews.forEach(function (v) { v.classList.toggle('is-active', v.getAttribute('data-body-view') === mode); });
      });
    });

    var wrapBtn = box.querySelector('[data-wrap-toggle]');
    if (wrapBtn) {
      wrapBtn.addEventListener('click', function () {
        var active = wrapBtn.classList.toggle('is-active');
        codeViews.forEach(function (v) { v.classList.toggle('is-wrapped', active); });
      });
    }

    var copyBodyBtn = box.querySelector('[data-copy-body]');
    if (copyBodyBtn) {
      copyBodyBtn.addEventListener('click', function () {
        var activeView = box.querySelector('[data-body-view].is-active') || box.querySelector('[data-body-view]');
        var text = activeView ? (activeView.textContent || '') : '';
        copyText(text, copyBodyBtn, 'Copy Body');
      });
    }
  });

  document.querySelectorAll('[data-copy-text]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      copyText(btn.getAttribute('data-copy-text') || '', btn, 'Copy URL');
    });
  });

  function copyText(text, btn, originalLabel) {
    function flash() {
      btn.textContent = 'Copied!';
      setTimeout(function () { btn.textContent = originalLabel; }, 1400);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(flash).catch(fallbackCopy);
    } else {
      fallbackCopy();
    }
    function fallbackCopy() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) {}
      document.body.removeChild(ta);
      flash();
    }
  }

  var themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var root = document.documentElement;
      var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
      root.setAttribute('data-theme', next);
      themeBtn.textContent = next === 'light' ? 'Dark Mode' : 'Light Mode';
    });
  }

  var printBtn = document.getElementById('print-btn');
  if (printBtn) {
    printBtn.addEventListener('click', function () { window.print(); });
  }
})();
</script>
</body>
</html>`
}

export function exportReportAsJunitXml(rawReport: RunReport): string {
  const report = normalizeReport(rawReport)
  const failures = report.steps.filter((s) => s.status === 'failed').length
  const skipped = report.steps.filter((s) => s.status === 'skipped' || s.status === 'cancelled').length
  const totalSec = (report.durationMs / 1000).toFixed(3)

  const cases = report.steps
    .map((step) => {
      const timeSec = (step.durationMs / 1000).toFixed(3)
      const caseName = step.iterationIndex !== undefined
        ? `[Row ${step.iterationIndex + 1}] ${step.requestName}`
        : step.requestName
      const attrs = `classname="${escapeXml(report.sequenceName)}" name="${escapeXml(caseName)}" time="${timeSec}"`
      if (step.status === 'passed') {
        return `    <testcase ${attrs} />`
      }
      if (step.status === 'skipped' || step.status === 'cancelled') {
        const msg = step.error || `Step ${step.status}`
        return `    <testcase ${attrs}>\n      <skipped message="${escapeXml(msg)}" />\n    </testcase>`
      }
      const failedAssertions = step.assertions
        .filter((a) => !a.passed)
        .map((a) => `${a.message ?? a.assertionId} (actual: ${formatJsonValue(a.actual)}, expected: ${formatJsonValue(a.expected)})`)
      const detail = [step.error, ...failedAssertions].filter(Boolean).join('\n') || 'Step failed'
      return `    <testcase ${attrs}>\n      <failure message="${escapeXml(step.error ?? failedAssertions[0] ?? 'Assertion failed')}">${escapeXml(detail)}</failure>\n    </testcase>`
    })
    .join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<testsuites>',
    `  <testsuite name="${escapeXml(report.sequenceName)}" tests="${report.steps.length}" failures="${failures}" skipped="${skipped}" time="${totalSec}" timestamp="${escapeXml(report.startedAt)}">`,
    cases,
    '  </testsuite>',
    '</testsuites>'
  ].join('\n')
}

function renderRequestDocs(request: RequestDefinition, headingLevel: number): string[] {
  const h = '#'.repeat(Math.min(6, headingLevel))
  const lines: string[] = [
    `${h} \`${request.method}\` ${request.name}`,
    '',
    `\`${request.method} ${request.url || '/'}\``,
    ''
  ]
  if (request.description?.trim()) {
    lines.push(request.description.trim(), '')
  }

  const enabledQuery = request.query.filter((q) => q.enabled && q.key.trim())
  if (enabledQuery.length > 0) {
    lines.push('**Query Parameters**', '', '| Name | Value |', '| --- | --- |')
    for (const q of enabledQuery) lines.push(`| \`${q.key}\` | \`${q.value}\` |`)
    lines.push('')
  }

  const enabledHeaders = request.headers.filter((hdr) => hdr.enabled && hdr.key.trim())
  if (enabledHeaders.length > 0) {
    lines.push('**Headers**', '', '| Name | Value |', '| --- | --- |')
    for (const hdr of enabledHeaders) lines.push(`| \`${hdr.key}\` | \`${hdr.value}\` |`)
    lines.push('')
  }

  if (request.auth.type !== 'none') {
    lines.push(`**Authentication:** \`${request.auth.type}\` (credentials managed via encrypted environment secrets)`, '')
  }

  if (request.body.type === 'raw' && request.body.content.trim()) {
    const lang = request.body.format === 'json' ? 'json' : request.body.format === 'xml' ? 'xml' : ''
    lines.push('**Request Body**', '', `\`\`\`${lang}`, request.body.content, '```', '')
  } else if (request.body.type === 'graphql' && request.body.query.trim()) {
    lines.push('**GraphQL Query**', '', '```graphql', request.body.query, '```', '')
    if (request.body.variables.trim()) {
      lines.push('**GraphQL Variables**', '', '```json', request.body.variables, '```', '')
    }
  } else if (request.body.type === 'urlencoded' && request.body.fields.length > 0) {
    lines.push('**Form Fields (URL-encoded)**', '', '| Field | Value |', '| --- | --- |')
    for (const f of request.body.fields.filter((entry) => entry.enabled)) {
      lines.push(`| \`${f.key}\` | \`${f.value}\` |`)
    }
    lines.push('')
  } else if (request.body.type === 'multipart' && request.body.fields.length > 0) {
    lines.push('**Multipart Fields**', '', '| Field | Type | Value |', '| --- | --- |')
    for (const f of request.body.fields.filter((entry) => entry.enabled)) {
      const typeLabel = f.type === 'file' && f.encoding && f.encoding !== 'file' ? `file (${f.encoding})` : f.type
      lines.push(`| \`${f.key}\` | ${typeLabel} | \`${f.type === 'file' ? f.filePath : f.value}\` |`)
    }
    lines.push('')
  }

  if (request.examples && request.examples.length > 0) {
    lines.push('**Response Examples**', '')
    for (const ex of request.examples) {
      lines.push(`- **${ex.name || `HTTP ${ex.status}`}** (\`${ex.status}\`)`, '')
      if (ex.body.trim()) {
        const trimmed = ex.body.trim()
        const lang = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : trimmed.startsWith('<') ? 'xml' : ''
        lines.push(`\`\`\`${lang}`, ex.body, '```', '')
      }
    }
  }

  return lines
}

function renderFolderDocs(folder: CollectionFolder, level: number): string[] {
  const h = '#'.repeat(Math.min(6, level))
  const lines: string[] = [`${h} ${folder.name}`, '']
  for (const req of folder.requests) {
    lines.push(...renderRequestDocs(req, level + 1))
  }
  for (const nested of folder.folders) {
    lines.push(...renderFolderDocs(nested, level + 1))
  }
  return lines
}

export function exportCollectionDocsAsMarkdown(collection: Collection): string {
  const lines: string[] = [`# ${collection.name}`, '']
  if (collection.description?.trim()) {
    lines.push(collection.description.trim(), '')
  }
  for (const req of collection.requests) {
    lines.push(...renderRequestDocs(req, 2))
  }
  for (const folder of collection.folders) {
    lines.push(...renderFolderDocs(folder, 2))
  }
  return lines.join('\n')
}
