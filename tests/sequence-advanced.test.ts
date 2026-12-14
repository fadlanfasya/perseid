import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { executeSequence } from '../src/main/sequence-runner'
import { parseSequenceDataInput } from '../src/shared/data-table'
import { runCli } from '../src/cli/runner'
import type { SequenceStepProgressEvent } from '../src/shared/ipc'
import type { WorkspaceData } from '../src/shared/storage'
import type { SequenceDefinition } from '../src/shared/testing'
import { createCollection, createRequest, createSequence, createSequenceStep } from '../src/renderer/src/workspace-utils'

const emptyRuntime = () => ({
  variables: new Map<string, string>(),
  secretsById: new Map<string, string>(),
  secretValues: [] as string[],
  historyLimit: 0
})

describe('next-level sequence runner', () => {
  it('supports step delay, retries until passing, and reports attempt counts', async () => {
    const col = createCollection()
    const req = createRequest()
    req.name = 'Flaky endpoint'
    req.url = 'http://127.0.0.1:9999/flaky'
    col.requests.push(req)

    const seq: SequenceDefinition = createSequence()
    const step = createSequenceStep(req.id)
    step.delayMs = 20
    step.retryCount = 2
    step.retryDelayMs = 10
    step.assertions = [{ id: 'a1', source: 'status', operator: 'equals', expected: 200 }]
    seq.steps.push(step)

    let callCount = 0
    const flakyFetch: typeof fetch = async () => {
      callCount += 1
      if (callCount < 3) {
        return new Response('{"error":"temporary"}', { status: 503, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }

    const phases: SequenceStepProgressEvent['phase'][] = []
    const report = await executeSequence({
      runId: 'run-retry',
      sequence: seq,
      collections: [col],
      runtime: emptyRuntime(),
      fetchRequest: flakyFetch,
      onStepProgress: (p) => phases.push(p.phase)
    })

    expect(report.status).toBe('passed')
    expect(callCount).toBe(3)
    expect(report.steps[0].attempts).toBe(3)
    expect(report.steps[0].delayedMs).toBe(20)
    expect(phases).toContain('waiting')
    expect(phases).toContain('retrying')
    expect(phases[phases.length - 1]).toBe('passed')
  })

  it('continues subsequent steps when continueOnFailure is enabled', async () => {
    const col = createCollection()
    const step1Req = createRequest()
    step1Req.name = 'Optional check'
    step1Req.url = 'http://127.0.0.1:9999/fail'
    const step2Req = createRequest()
    step2Req.name = 'Cleanup'
    step2Req.url = 'http://127.0.0.1:9999/cleanup'
    col.requests.push(step1Req, step2Req)

    const seq = createSequence()
    const s1 = createSequenceStep(step1Req.id)
    s1.continueOnFailure = true
    s1.assertions = [{ id: 'a1', source: 'status', operator: 'equals', expected: 200 }]
    const s2 = createSequenceStep(step2Req.id)
    s2.assertions = [{ id: 'a2', source: 'status', operator: 'equals', expected: 200 }]
    seq.steps.push(s1, s2)

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.endsWith('/fail')) return new Response('nope', { status: 500 })
      return new Response('cleaned', { status: 200 })
    }

    const report = await executeSequence({
      runId: 'run-continue',
      sequence: seq,
      collections: [col],
      runtime: emptyRuntime(),
      fetchRequest: mockFetch
    })

    expect(report.status).toBe('failed')
    expect(report.steps).toHaveLength(2)
    expect(report.steps[0].status).toBe('failed')
    expect(report.steps[1].status).toBe('passed')
  })

  it('evaluates responseTime (< ms) and regex assertions on body, header, and JSON fields', async () => {
    const col = createCollection()
    const req = createRequest()
    req.url = 'http://127.0.0.1:9999/orders'
    col.requests.push(req)

    const seq = createSequence()
    const step = createSequenceStep(req.id)
    step.assertions = [
      { id: 'rt', source: 'responseTime', operator: 'lessThan', expected: 5000 },
      { id: 'hdr', source: 'header', path: 'x-trace-id', operator: 'matches', expected: '^trc_[a-z0-9]+$' },
      { id: 'body', source: 'body', operator: 'matches', expected: '"orderId":"ord_\\d+"' },
      { id: 'json', source: 'json', path: 'orderId', operator: 'matches', expected: '^ord_\\d{4}$' }
    ]
    seq.steps.push(step)

    const mockFetch: typeof fetch = async () => new Response(
      JSON.stringify({ orderId: 'ord_4821', status: 'paid' }),
      { status: 200, headers: { 'Content-Type': 'application/json', 'X-Trace-Id': 'trc_9f8a1' } }
    )

    const report = await executeSequence({
      runId: 'run-assert',
      sequence: seq,
      collections: [col],
      runtime: emptyRuntime(),
      fetchRequest: mockFetch
    })

    expect(report.status).toBe('passed')
    expect(report.steps[0].assertions.every((a) => a.passed)).toBe(true)
  })

  it('runs data-driven batch iterations with CSV/JSON rows and records per-iteration reports', async () => {
    const parsedCsv = parseSequenceDataInput('email,role\n"alice,dev@example.com",admin\nbob@example.com,member\nfail@example.com,blocked')
    expect(parsedCsv.format).toBe('csv')
    expect(parsedCsv.columns).toEqual(['email', 'role'])
    expect(parsedCsv.rows[0].email).toBe('alice,dev@example.com')

    const parsedJson = parseSequenceDataInput('[{"email":"a@b.com","role":"user"}]')
    expect(parsedJson.format).toBe('json')
    expect(parsedJson.rows).toEqual([{ email: 'a@b.com', role: 'user' }])

    const col = createCollection()
    const req = createRequest()
    req.name = 'Invite user'
    req.url = 'http://127.0.0.1:9999/invite?email={{email}}&role={{role}}'
    col.requests.push(req)

    const seq = createSequence()
    const step = createSequenceStep(req.id)
    step.assertions = [{ id: 's', source: 'status', operator: 'equals', expected: 200 }]
    seq.steps.push(step)

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('blocked')) return new Response('{"ok":false}', { status: 403 })
      return new Response('{"ok":true}', { status: 200 })
    }

    const report = await executeSequence({
      runId: 'run-batch',
      sequence: seq,
      collections: [col],
      runtime: emptyRuntime(),
      dataRows: parsedCsv.rows,
      fetchRequest: mockFetch
    })

    expect(report.status).toBe('failed')
    expect(report.iterations).toHaveLength(3)
    expect(report.iterations?.[0].status).toBe('passed')
    expect(report.iterations?.[1].status).toBe('passed')
    expect(report.iterations?.[2].status).toBe('failed')
    expect(report.steps).toHaveLength(3)
    expect(report.steps.map((s) => s.iterationIndex)).toEqual([0, 1, 2])
  })
})

describe('headless CLI runner', () => {
  it('runs a sequence with CSV data and writes a JUnit XML report', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'perseid-cli-'))
    try {
      const col = createCollection()
      const req = createRequest()
      req.name = 'Health check'
      req.url = '{{baseUrl}}/health?tag={{tag}}'
      col.requests.push(req)

      const seq = createSequence()
      seq.name = 'Smoke Suite'
      const step = createSequenceStep(req.id)
      step.assertions = [{ id: 's1', source: 'status', operator: 'equals', expected: 200 }]
      seq.steps.push(step)

      const workspace: WorkspaceData = {
        collections: [col],
        environments: [
          {
            id: 'env-1',
            name: 'CI',
            variables: [{ id: 'v1', key: 'baseUrl', value: 'http://127.0.0.1:9999', enabled: true, secret: false }]
          }
        ],
        sequences: [seq],
        settings: {
          activeEnvironmentId: 'env-1',
          requestTimeoutMs: 15000,
          historyLimit: 100,
          reportRetention: 20
        }
      }

      const wsPath = path.join(tmpDir, 'workspace.json')
      const dataPath = path.join(tmpDir, 'rows.csv')
      const junitPath = path.join(tmpDir, 'junit.xml')
      await fs.writeFile(wsPath, JSON.stringify({ version: 1, data: workspace }), 'utf8')
      await fs.writeFile(dataPath, 'tag\nalpha\nbeta\n', 'utf8')

      const stdout: string[] = []
      const stderr: string[] = []

      const listCode = await runCli(['list', '--workspace', wsPath], {
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line)
      })
      expect(listCode).toBe(0)
      expect(stdout.join('\n')).toContain('Smoke Suite')

      const runCode = await runCli(
        ['run', '--workspace', wsPath, '--sequence', 'Smoke Suite', '--data', dataPath, '--junit', junitPath],
        {
          stdout: (line) => stdout.push(line),
          stderr: (line) => stderr.push(line),
          fetchRequest: async () => new Response('{"ok":true}', { status: 200 })
        }
      )

      expect(runCode).toBe(0)
      expect(stderr).toEqual([])
      const xml = await fs.readFile(junitPath, 'utf8')
      expect(xml).toContain('tests="2"')
      expect(xml).toContain('failures="0"')
      expect(xml).toContain('[Row 1] Health check')
      expect(xml).toContain('[Row 2] Health check')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
