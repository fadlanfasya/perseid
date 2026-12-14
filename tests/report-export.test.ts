import { describe, expect, it } from 'vitest'
import type { Collection } from '../src/shared/domain'
import {
  exportCollectionDocsAsMarkdown,
  exportReportAsHtml,
  exportReportAsJunitXml,
  exportReportAsMarkdown
} from '../src/shared/report-export'
import type { RunReport } from '../src/shared/testing'

const sampleReport: RunReport = {
  id: 'rep-1',
  sequenceId: 'seq-1',
  sequenceName: 'Checkout Flow',
  status: 'failed',
  startedAt: '2026-12-02T10:00:00.000Z',
  finishedAt: '2026-12-02T10:00:01.200Z',
  durationMs: 1200,
  steps: [
    {
      stepId: 'step-1',
      requestId: 'req-1',
      requestName: 'Login',
      requestMethod: 'POST',
      requestUrl: 'https://api.example.test/auth/login',
      status: 'passed',
      startedAt: '2026-12-02T10:00:00.000Z',
      durationMs: 320,
      response: {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-request-id': 'req-abc-123' },
        bodyPreview: '{"jwt":"***","user":{"id":"u-1","role":"admin"}}',
        sizeBytes: 48,
        durationMs: 320
      },
      assertions: [{ assertionId: 'a-1', passed: true, actual: 200, expected: 200, message: 'Status is 200' }],
      extractions: [{ extractionId: 'e-1', variable: 'jwt', success: true, value: undefined, redacted: true }]
    },
    {
      stepId: 'step-2',
      requestId: 'req-2',
      requestName: 'Create Order',
      requestMethod: 'POST',
      requestUrl: 'https://api.example.test/orders',
      status: 'failed',
      startedAt: '2026-12-02T10:00:00.320Z',
      durationMs: 880,
      error: 'Expected status 201',
      response: {
        status: 500,
        headers: { 'content-type': 'application/json' },
        bodyPreview: '{"error":"INSUFFICIENT_STOCK","sku":"SKU-99"}',
        sizeBytes: 45,
        durationMs: 880,
        truncated: true
      },
      assertions: [{ assertionId: 'a-2', passed: false, actual: 500, expected: 201, message: 'Status is 201' }],
      extractions: []
    },
    {
      stepId: 'step-3',
      requestId: 'req-3',
      requestName: 'Send Receipt',
      requestMethod: 'POST',
      requestUrl: 'https://api.example.test/receipts',
      status: 'skipped',
      durationMs: 0,
      error: 'Skipped because an earlier step did not pass.',
      assertions: [],
      extractions: []
    }
  ]
}

describe('report and docs exporters', () => {
  it('exports Allure-style Markdown, HTML, and JUnit XML with summaries, response details, and secret redaction', () => {
    const md = exportReportAsMarkdown(sampleReport)
    expect(md).toContain('# Perseid Run Report — Checkout Flow')
    expect(md).toContain('## Summary')
    expect(md).toContain('| Passed | 1 | 33.3% |')
    expect(md).toContain('| Failed | 1 | 33.3% |')
    expect(md).toContain('| Skipped | 1 | 33.3% |')
    expect(md).toContain('## Overview')
    expect(md).toContain('`POST` `https://api.example.test/auth/login`')
    expect(md).toContain('`{{jwt}}`: ••••••••')
    expect(md).toContain('FAIL | Status is 201')
    // Response headers and pretty-printed JSON response bodies
    expect(md).toContain('<summary>Response Headers (2)</summary>')
    expect(md).toContain('`x-request-id` | `req-abc-123`')
    expect(md).toContain('<summary>Response Body (JSON · 48 B)</summary>')
    expect(md).toContain('"role": "admin"')
    // Failed step response body auto-expanded with truncation notice
    expect(md).toContain('<details open>\n<summary>Response Body (JSON · 45 B · truncated)</summary>')
    expect(md).toContain('"error": "INSUFFICIENT_STOCK"')
    expect(md).toContain('Response preview was truncated')

    const html = exportReportAsHtml(sampleReport)
    expect(html).toContain('<!doctype html>')
    expect(html).toContain('Checkout Flow')
    expect(html).toContain('••••••••')
    // Allure-style dashboard sections, donut chart, master-detail & timeline
    expect(html).toContain('id="view-overview"')
    expect(html).toContain('id="view-steps"')
    expect(html).toContain('id="view-timeline"')
    expect(html).toContain('class="donut-svg"')
    expect(html).toContain('data-status-filter="failed"')
    expect(html).toContain('id="step-search"')
    // Response attachments (body, headers, truncation warning)
    expect(html).toContain('Response Attachments')
    expect(html).toContain('INSUFFICIENT_STOCK')
    expect(html).toContain('req-abc-123')
    expect(html).toContain('https://api.example.test/orders')
    expect(html).toContain('Response body preview was truncated')

    const junit = exportReportAsJunitXml(sampleReport)
    expect(junit).toContain('<testsuite name="Checkout Flow" tests="3" failures="1" skipped="1"')
    expect(junit).toContain('<testcase classname="Checkout Flow" name="Login"')
    expect(junit).toContain('<failure message="Expected status 201">')
    expect(junit).toContain('<skipped message="Skipped because an earlier step did not pass."')
  })

  it('safely escapes HTML/XSS payloads, handles markdown fences inside response bodies, and renders data iterations', () => {
    const trickyReport: RunReport = {
      id: 'rep-xss',
      sequenceId: 'seq-xss',
      sequenceName: 'Safety <script>alert(1)</script>',
      status: 'passed',
      startedAt: '2026-12-02T12:00:00.000Z',
      finishedAt: '2026-12-02T12:00:00.500Z',
      durationMs: 500,
      iterations: [
        {
          index: 0,
          data: { email: 'alice@example.test', role: 'buyer' },
          status: 'passed',
          durationMs: 500,
          steps: []
        }
      ],
      steps: [
        {
          stepId: 'step-1',
          requestId: 'req-1',
          requestName: 'Echo Markdown & HTML',
          requestMethod: 'GET',
          requestUrl: 'https://api.example.test/echo?q=<b>hi</b>',
          status: 'passed',
          durationMs: 500,
          iterationIndex: 0,
          response: {
            status: 200,
            headers: { 'content-type': 'text/plain', 'x-evil': '<img src=x onerror=alert(1)>' },
            bodyPreview: 'Here is code:\n```\n<script>alert("xss")</script>\n```',
            sizeBytes: 54,
            durationMs: 500
          },
          assertions: [],
          extractions: []
        }
      ]
    }
    trickyReport.iterations![0].steps = trickyReport.steps

    const md = exportReportAsMarkdown(trickyReport)
    expect(md).toContain('### Data Iterations')
    expect(md).toContain('`email=alice@example.test`, `role=buyer`')
    // Uses 4-backtick fence because body contains triple backticks
    expect(md).toContain('````text')
    expect(md).toContain('````')

    const html = exportReportAsHtml(trickyReport)
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).not.toContain('<script>alert("xss")</script>')
    expect(html).not.toContain('<img src=x onerror=alert(1)>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('Data-Driven Iterations')
    expect(html).toContain('alice@example.test')
  })

  it('exports collection API documentation as Markdown', () => {
    const collection: Collection = {
      id: 'col-1',
      name: 'Orders API',
      description: 'Order management endpoints',
      requests: [
        {
          id: 'req-1',
          name: 'Create Order',
          description: 'Places a new customer order',
          method: 'POST',
          url: '{{baseUrl}}/orders',
          query: [{ id: 'q-1', key: 'dryRun', value: 'false', enabled: true }],
          headers: [{ id: 'h-1', key: 'X-Tenant', value: 'main', enabled: true }],
          auth: { type: 'bearer', tokenSecretId: 'sec-1' },
          body: { type: 'raw', format: 'json', content: '{"itemId": 1}' },
          timeoutMs: 10000
        }
      ],
      folders: []
    }

    const md = exportCollectionDocsAsMarkdown(collection)
    expect(md).toContain('# Orders API')
    expect(md).toContain('## `POST` Create Order')
    expect(md).toContain('| `dryRun` | `false` |')
    expect(md).toContain('```json')
  })
})
