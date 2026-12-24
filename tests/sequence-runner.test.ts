import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executeSequence } from '../src/main/sequence-runner'
import { redactHistoryEntry } from '../src/main/secrets'
import type { RuntimeEnvironment } from '../src/main/http-engine'
import type { Collection, HistoryEntry, RequestDefinition } from '../src/shared/domain'
import type { SequenceDefinition, SequenceStep } from '../src/shared/testing'
import { createCollection, createRequest } from '../src/renderer/src/workspace-utils'
import { startTestServer, type TestApi } from './support/test-server'

let api: TestApi

beforeAll(async () => {
  api = await startTestServer()
})

afterAll(async () => {
  await api.close()
})

function runtime(variables: [string, string][] = [], secretValues: string[] = []): RuntimeEnvironment {
  return {
    variables: new Map(variables),
    secretsById: new Map(),
    secretValues,
    historyLimit: 100
  }
}

function savedRequest(url: string, changes: Partial<RequestDefinition> = {}): RequestDefinition {
  return { ...createRequest(), url, ...changes }
}

function collectionWith(...requests: RequestDefinition[]): Collection[] {
  const collection = createCollection()
  collection.requests = requests
  return [collection]
}

function makeStep(requestId: string, changes: Partial<SequenceStep> = {}): SequenceStep {
  return {
    id: crypto.randomUUID(),
    requestId,
    assertions: [],
    extractions: [],
    ...changes
  }
}

describe('sequential API runner', () => {
  it('extracts a response value and interpolates it into the next request', async () => {
    const listUsers = savedRequest(`${api.baseUrl}/api/users`)
    const getUser = savedRequest(`${api.baseUrl}/api/users/{{userId}}`)
    const sequence: SequenceDefinition = {
      id: 'seq-chain',
      name: 'List then load user',
      steps: [
        makeStep(listUsers.id, {
          extractions: [
            { id: 'extract-id', variable: 'userId', source: 'json', path: '0.id' },
            { id: 'extract-header', variable: 'responseType', source: 'header', path: 'content-type' }
          ],
          assertions: [{ id: 'assert-list', source: 'status', operator: 'equals', expected: 200 }]
        }),
        makeStep(getUser.id, {
          assertions: [
            { id: 'assert-user', source: 'json', path: 'name', operator: 'equals', expected: 'Ada Lovelace' },
            { id: 'assert-name', source: 'json', path: 'name', operator: 'contains', expected: 'Ada' },
            { id: 'assert-id-exists', source: 'json', path: 'id', operator: 'exists' },
            { id: 'assert-header', source: 'header', path: 'content-type', operator: 'contains', expected: 'application/json' }
          ]
        })
      ]
    }
    const history: HistoryEntry[] = []

    const report = await executeSequence({
      runId: 'run-chain',
      sequence,
      collections: collectionWith(listUsers, getUser),
      runtime: runtime(),
      onRequestComplete: async (entry) => { history.push(entry) }
    })

    expect(report.status).toBe('passed')
    expect(report.steps.map((step) => step.status)).toEqual(['passed', 'passed'])
    expect(report.steps[0].extractions[0].value).toBe('usr_001')
    expect(report.steps[0].extractions[1].value).toContain('application/json')
    expect(report.steps[1].assertions.every((assertion) => assertion.passed)).toBe(true)
    expect(history).toHaveLength(2)
  })

  it('stops after a failed assertion and marks remaining steps skipped', async () => {
    const missingUser = savedRequest(`${api.baseUrl}/api/users/usr_missing`)
    const health = savedRequest(`${api.baseUrl}/api/health`)
    const sequence: SequenceDefinition = {
      id: 'seq-stop',
      name: 'Stop on failure',
      steps: [
        makeStep(missingUser.id, { assertions: [{ id: 'expect-200', source: 'status', operator: 'equals', expected: 200 }] }),
        makeStep(health.id)
      ]
    }
    const history: HistoryEntry[] = []

    const report = await executeSequence({
      runId: 'run-stop',
      sequence,
      collections: collectionWith(missingUser, health),
      runtime: runtime(),
      onRequestComplete: async (entry) => { history.push(entry) }
    })

    expect(report.status).toBe('failed')
    expect(report.steps.map((step) => step.status)).toEqual(['failed', 'skipped'])
    expect(history).toHaveLength(1)
  })

  it('cancels the active step and marks the run cancelled', async () => {
    const request = savedRequest('http://never-responds.test/api')
    const sequence: SequenceDefinition = {
      id: 'seq-cancel',
      name: 'Cancel me',
      steps: [makeStep(request.id)]
    }
    const controller = new AbortController()
    const neverRespond: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      const abort = () => reject(new DOMException('Aborted', 'AbortError'))
      if (init?.signal?.aborted) abort()
      else init?.signal?.addEventListener('abort', abort, { once: true })
    })
    setTimeout(() => controller.abort(), 15)

    const report = await executeSequence({
      runId: 'run-cancel',
      sequence,
      collections: collectionWith(request),
      runtime: runtime(),
      signal: controller.signal,
      fetchRequest: neverRespond
    })

    expect(report.status).toBe('cancelled')
    expect(report.steps[0].status).toBe('cancelled')
  })

  it('redacts secrets extracted from responses in reports and later step histories', async () => {
    const secret = 'sequence-secret +/='
    const first = savedRequest(`${api.baseUrl}/api/echo`, {
      headers: [{ id: 'header-1', key: 'X-Test', value: '{{seed}}', enabled: true }]
    })
    const second = savedRequest(`${api.baseUrl}/api/echo`, {
      headers: [{ id: 'header-2', key: 'X-Test', value: '{{accessToken}}', enabled: true }]
    })
    const sequence: SequenceDefinition = {
      id: 'seq-secret',
      name: 'Keep token private',
      steps: [
        makeStep(first.id, { extractions: [{ id: 'token', variable: 'accessToken', source: 'json', path: 'testHeader', secret: true }] }),
        makeStep(second.id)
      ]
    }
    const histories: HistoryEntry[] = []

    const report = await executeSequence({
      runId: 'run-secret',
      sequence,
      collections: collectionWith(first, second),
      runtime: runtime([['seed', secret]], [secret]),
      onRequestComplete: async (entry, secrets) => { histories.push(redactHistoryEntry(entry, secrets)) }
    })

    expect(report.status).toBe('passed')
    expect(report.steps[0].extractions[0].redacted).toBe(true)
    expect(report.steps[0].extractions[0].value).toBeUndefined()
    expect(JSON.stringify(report)).not.toContain(secret)
    expect(JSON.stringify(histories)).not.toContain(secret)
  })

  it('pauses for a manual OTP pop-up input, injects the JSON body field, shares {{otp}} to later steps, and redacts secret values', async () => {
    const otpCode = '482910'
    const sendOtp = savedRequest(`${api.baseUrl}/api/health`, { name: 'Send OTP' })
    const verifyOtp = savedRequest(`${api.baseUrl}/api/echo`, {
      name: 'Verify OTP',
      method: 'POST',
      body: {
        type: 'raw',
        format: 'json',
        content: JSON.stringify({ email: 'user@example.com', otp: '' })
      }
    })
    const followUp = savedRequest(`${api.baseUrl}/api/echo`, {
      name: 'Use OTP variable',
      headers: [{ id: 'h-otp', key: 'X-Test', value: '{{otp}}', enabled: true }]
    })

    const promptId = 'prompt-otp'
    const sequence: SequenceDefinition = {
      id: 'seq-otp',
      name: 'OTP Verification Flow',
      steps: [
        makeStep(sendOtp.id, { assertions: [{ id: 'a1', source: 'status', operator: 'equals', expected: 200 }] }),
        makeStep(verifyOtp.id, {
          prompts: [
            {
              id: promptId,
              label: 'Tolong Masukan OTP',
              variable: 'otp',
              bodyField: 'otp',
              secret: true
            }
          ],
          assertions: [
            { id: 'a2', source: 'status', operator: 'equals', expected: 200 },
            { id: 'a3', source: 'json', path: 'body', operator: 'contains', expected: otpCode }
          ]
        }),
        makeStep(followUp.id, {
          assertions: [{ id: 'a4', source: 'json', path: 'testHeader', operator: 'equals', expected: otpCode }]
        })
      ]
    }

    const promptedLabels: string[] = []
    const histories: HistoryEntry[] = []
    const report = await executeSequence({
      runId: 'run-otp',
      sequence,
      collections: collectionWith(sendOtp, verifyOtp, followUp),
      runtime: runtime(),
      onPromptInput: async (promptReq) => {
        promptedLabels.push(promptReq.prompts[0].label)
        return {
          runId: promptReq.runId,
          stepId: promptReq.stepId,
          cancelled: false,
          values: { [promptId]: otpCode }
        }
      },
      onRequestComplete: async (entry, secrets) => {
        histories.push(redactHistoryEntry(entry, secrets))
      }
    })

    expect(promptedLabels).toEqual(['Tolong Masukan OTP'])
    expect(report.status).toBe('passed')
    expect(report.steps.map((s) => s.status)).toEqual(['passed', 'passed', 'passed'])
    // Original saved request must not be mutated
    expect(verifyOtp.body.type === 'raw' && JSON.parse(verifyOtp.body.content).otp).toBe('')
    // Secret OTP is redacted from report and persisted history
    expect(JSON.stringify(report)).not.toContain(otpCode)
    expect(JSON.stringify(histories)).not.toContain(otpCode)
  })

  it('cancels the sequence cleanly when the user cancels the OTP pop-up', async () => {
    const verifyOtp = savedRequest(`${api.baseUrl}/api/echo`, { method: 'POST' })
    const afterStep = savedRequest(`${api.baseUrl}/api/health`)
    const sequence: SequenceDefinition = {
      id: 'seq-otp-cancel',
      name: 'Cancelled OTP Flow',
      steps: [
        makeStep(verifyOtp.id, {
          prompts: [{ id: 'p1', label: 'Tolong Masukan OTP', variable: 'otp', bodyField: 'otp' }]
        }),
        makeStep(afterStep.id)
      ]
    }

    const report = await executeSequence({
      runId: 'run-otp-cancel',
      sequence,
      collections: collectionWith(verifyOtp, afterStep),
      runtime: runtime(),
      onPromptInput: async (promptReq) => ({
        runId: promptReq.runId,
        stepId: promptReq.stepId,
        cancelled: true,
        values: {}
      })
    })

    expect(report.status).toBe('cancelled')
    expect(report.steps.map((s) => s.status)).toEqual(['cancelled', 'skipped'])
  })

  it('emits real-time step progress events in order (prompting, running, passed, failed, skipped)', async () => {
    const stepOne = savedRequest(`${api.baseUrl}/api/health`)
    const stepTwo = savedRequest(`${api.baseUrl}/api/users/missing-id`)
    const stepThree = savedRequest(`${api.baseUrl}/api/health`)
    const sequence: SequenceDefinition = {
      id: 'seq-progress',
      name: 'Progress Flow',
      steps: [
        makeStep(stepOne.id, {
          prompts: [{ id: 'p-1', label: 'Code', variable: 'code' }]
        }),
        makeStep(stepTwo.id, {
          assertions: [{ id: 'a-1', source: 'status', operator: 'equals', expected: 200 }]
        }),
        makeStep(stepThree.id)
      ]
    }

    const events: string[] = []
    const report = await executeSequence({
      runId: 'run-progress',
      sequence,
      collections: collectionWith(stepOne, stepTwo, stepThree),
      runtime: runtime(),
      onPromptInput: async (promptReq) => ({
        runId: promptReq.runId,
        stepId: promptReq.stepId,
        cancelled: false,
        values: { 'p-1': '1234' }
      }),
      onStepProgress: (progress) => {
        events.push(`${progress.stepIndex}:${progress.phase}`)
      }
    })

    expect(report.status).toBe('failed')
    expect(events).toEqual([
      '0:prompting',
      '0:running',
      '0:passed',
      '1:running',
      '1:failed',
      '2:skipped'
    ])
  })

  it('skips disabled steps and supports partial range runs with seedVariables', async () => {
    const stepOne = savedRequest(`${api.baseUrl}/api/health`)
    const stepTwo = savedRequest(`${api.baseUrl}/api/echo`, {
      headers: [{ id: 'h-seed', key: 'X-Test', value: '{{carriedToken}}', enabled: true }]
    })
    const stepThree = savedRequest(`${api.baseUrl}/api/health`)
    const sequence: SequenceDefinition = {
      id: 'seq-disabled-range',
      name: 'Disabled & Partial Flow',
      steps: [
        makeStep(stepOne.id, { disabled: true }),
        makeStep(stepTwo.id, {
          assertions: [{ id: 'a-seed', source: 'json', path: 'testHeader', operator: 'equals', expected: 'tok-999' }]
        }),
        makeStep(stepThree.id)
      ]
    }

    const fullReport = await executeSequence({
      runId: 'run-disabled',
      sequence,
      collections: collectionWith(stepOne, stepTwo, stepThree),
      runtime: runtime(),
      seedVariables: { carriedToken: 'tok-999' }
    })
    expect(fullReport.status).toBe('passed')
    expect(fullReport.steps.map((s) => s.status)).toEqual(['skipped', 'passed', 'passed'])
    expect(fullReport.steps[0].error).toContain('disabled')

    const singleReport = await executeSequence({
      runId: 'run-single',
      sequence,
      collections: collectionWith(stepOne, stepTwo, stepThree),
      runtime: runtime(),
      startStepIndex: 1,
      endStepIndex: 1,
      seedVariables: { carriedToken: 'tok-999' }
    })
    expect(singleReport.status).toBe('passed')
    expect(singleReport.steps.map((s) => s.status)).toEqual(['skipped', 'passed', 'skipped'])
  })
})
