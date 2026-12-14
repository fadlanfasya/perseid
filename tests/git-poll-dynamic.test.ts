import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli/runner'
import { FolderWorkspaceStore, readFolderWorkspace } from '../src/main/folder-workspace'
import { executeHttpRequest, interpolateVariables, type RuntimeEnvironment } from '../src/main/http-engine'
import { executeSequence } from '../src/main/sequence-runner'
import type { SecretCipher } from '../src/main/secrets'
import type { Collection, RequestDefinition } from '../src/shared/domain'
import type { SequenceDefinition, SequenceStep } from '../src/shared/testing'
import { createCollection, createRequest } from '../src/renderer/src/workspace-utils'

const testCipher: SecretCipher = {
  encrypt: (value) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
  decrypt: (cipher) => Buffer.from(cipher.replace(/^enc:/, ''), 'base64').toString('utf8')
}

function emptyRuntime(variables: [string, string][] = []): RuntimeEnvironment {
  return {
    variables: new Map(variables),
    secretsById: new Map(),
    secretValues: [],
    historyLimit: 100
  }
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

function collectionWith(...requests: RequestDefinition[]): Collection[] {
  const collection = createCollection()
  collection.requests = requests
  return [collection]
}

describe('Dynamic variables, sequence polling & runIf, and Git-native folder workspace', () => {
  let tempRoot: string

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'perseid-vnext-test-'))
  })

  afterAll(async () => {
    await rm(tempRoot, { recursive: true, force: true })
  })

  it('resolves built-in dynamic variables in URL, headers, and body while preserving unresolved errors for unknown tokens', async () => {
    const vars = new Map<string, string>([['host', 'https://api.example.test']])
    const resolved = interpolateVariables(
      '{{host}}/orders/{{$uuid}}?ts={{$timestamp}}&n={{$randomInt(10,20)}}&hex={{$randomHex(12)}}&alpha={{$randomAlpha(6)}}&email={{$randomEmail}}&phone={{$randomPhone}}&date={{$date}}&iso={{$isoDate}}',
      vars
    )
    expect(resolved).toMatch(/^https:\/\/api\.example\.test\/orders\/[0-9a-f-]{36}\?ts=\d+&n=(1\d|20)&hex=[0-9a-f]{12}&alpha=[A-Za-z0-9]{6}&email=user\.[a-z0-9]+@example\.test&phone=\+628\d{10}&date=\d{4}-\d{2}-\d{2}&iso=\d{4}-\d{2}-\d{2}T/)
    expect(() => interpolateVariables('{{$unknownDynamicVar}}', vars)).toThrow('Unresolved environment variable')

    let seenBody = ''
    const mockFetch: typeof fetch = async (_input, init) => {
      seenBody = typeof init?.body === 'string' ? init.body : ''
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const req = createRequest()
    req.method = 'POST'
    req.url = 'https://api.example.test/users'
    req.body = {
      type: 'raw',
      format: 'json',
      content: '{"requestId":"{{$uuid}}","email":"{{$randomEmail}}","age":{{$randomInt(20,30)}}}'
    }
    const res = await executeHttpRequest(req, emptyRuntime(), undefined, mockFetch)
    expect(res.response.status).toBe(200)
    const body = JSON.parse(seenBody) as { requestId: string; email: string; age: number }
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/)
    expect(body.email).toContain('@example.test')
    expect(body.age).toBeGreaterThanOrEqual(20)
    expect(body.age).toBeLessThanOrEqual(30)
  })

  it('polls a sequence step until assertions pass and emits polling progress events', async () => {
    let callCount = 0
    const mockFetch: typeof fetch = async () => {
      callCount += 1
      const statusText = callCount < 3 ? 'PROCESSING' : 'COMPLETED'
      return new Response(JSON.stringify({ jobId: 'job_42', status: statusText, resultUrl: 'https://cdn.test/out.pdf' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const pollReq: RequestDefinition = {
      ...createRequest(),
      name: 'Poll job status',
      url: 'https://api.example.test/jobs/job_42'
    }
    const seq: SequenceDefinition = {
      id: 'seq-poll',
      name: 'Async Job Poll',
      steps: [
        makeStep(pollReq.id, {
          poll: { enabled: true, intervalMs: 100, maxAttempts: 5 },
          extractions: [{ id: 'e1', variable: 'resultUrl', source: 'json', path: 'resultUrl' }],
          assertions: [
            { id: 'a1', source: 'status', operator: 'equals', expected: 200 },
            { id: 'a2', source: 'json', path: 'status', operator: 'equals', expected: 'COMPLETED' }
          ]
        })
      ]
    }

    const phases: string[] = []
    const report = await executeSequence({
      runId: 'run-poll',
      sequence: seq,
      collections: collectionWith(pollReq),
      runtime: emptyRuntime(),
      fetchRequest: mockFetch,
      onStepProgress: (p) => phases.push(`${p.phase}:${p.attempt ?? 0}`)
    })

    expect(callCount).toBe(3)
    expect(report.status).toBe('passed')
    expect(report.steps[0].status).toBe('passed')
    expect(report.steps[0].attempts).toBe(3)
    expect(report.steps[0].extractions[0].value).toBe('https://cdn.test/out.pdf')
    expect(phases).toEqual(['running:1', 'polling:2', 'polling:3', 'passed:3'])
  })

  it('skips steps whose runIf condition is not met without failing the sequence', async () => {
    const calledUrls: string[] = []
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      calledUrls.push(url)
      if (url.endsWith('/login')) {
        return new Response(JSON.stringify({ requireOtp: 'false', token: 'tok_123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const loginReq = { ...createRequest(), name: 'Login', url: 'https://api.example.test/login' }
    const otpReq = { ...createRequest(), name: 'Verify OTP', url: 'https://api.example.test/verify-otp' }
    const profileReq = { ...createRequest(), name: 'Get Profile', url: 'https://api.example.test/profile' }

    const seq: SequenceDefinition = {
      id: 'seq-cond',
      name: 'Conditional OTP Flow',
      steps: [
        makeStep(loginReq.id, {
          extractions: [{ id: 'ex1', variable: 'requireOtp', source: 'json', path: 'requireOtp' }],
          assertions: [{ id: 'as1', source: 'status', operator: 'equals', expected: 200 }]
        }),
        makeStep(otpReq.id, {
          runIf: { variable: 'requireOtp', operator: 'equals', expected: 'true' },
          assertions: [{ id: 'as2', source: 'status', operator: 'equals', expected: 200 }]
        }),
        makeStep(profileReq.id, {
          runIf: { variable: 'requireOtp', operator: 'exists' },
          assertions: [{ id: 'as3', source: 'status', operator: 'equals', expected: 200 }]
        })
      ]
    }

    const report = await executeSequence({
      runId: 'run-cond',
      sequence: seq,
      collections: collectionWith(loginReq, otpReq, profileReq),
      runtime: emptyRuntime(),
      fetchRequest: mockFetch
    })

    expect(report.status).toBe('passed')
    expect(report.steps.map((s) => s.status)).toEqual(['passed', 'skipped', 'passed'])
    expect(calledUrls).toEqual(['https://api.example.test/login', 'https://api.example.test/profile'])
  })

  it('persists Git-native YAML folder workspace with 1 file per item, keeps secrets out of Git, and runs via CLI with --html export', async () => {
    const gitFolder = join(tempRoot, 'git-workspace')
    const vaultDir = join(tempRoot, 'vault-dir')
    const store = new FolderWorkspaceStore(gitFolder, vaultDir, testCipher)

    const loginReq: RequestDefinition = {
      ...createRequest(),
      name: 'Create Order',
      method: 'POST',
      url: '{{baseUrl}}/orders/{{$uuid}}',
      body: { type: 'raw', format: 'json', content: '{"email":"{{$randomEmail}}"}' }
    }
    const statusReq: RequestDefinition = {
      ...createRequest(),
      name: 'Check Order',
      method: 'GET',
      url: '{{baseUrl}}/orders/status'
    }

    const collection = createCollection()
    collection.name = 'Commerce API'
    collection.requests = [loginReq]
    collection.folders = [
      {
        id: 'folder-orders',
        name: 'Order Status',
        folders: [],
        requests: [statusReq]
      }
    ]

    const envId = 'env-staging'
    const secretVarId = 'var-secret-key'
    const secretPlaintext = 'super-secret-api-token-999'
    const seq: SequenceDefinition = {
      id: 'seq-order-flow',
      name: 'Order E2E',
      steps: [
        makeStep(loginReq.id, {
          assertions: [{ id: 'a1', source: 'status', operator: 'equals', expected: 200 }]
        }),
        makeStep(statusReq.id, {
          poll: { enabled: true, intervalMs: 100, maxAttempts: 3 },
          assertions: [{ id: 'a2', source: 'json', path: 'ready', operator: 'equals', expected: true }]
        })
      ]
    }

    const saved = await store.save({
      collections: [collection],
      environments: [
        {
          id: envId,
          name: 'Staging',
          variables: [
            { id: 'v1', key: 'baseUrl', value: 'https://staging.example.test', enabled: true, secret: false },
            { id: secretVarId, key: 'apiToken', value: '', enabled: true, secret: true }
          ]
        }
      ],
      sequences: [seq],
      settings: {
        activeEnvironmentId: envId,
        requestTimeoutMs: 15000,
        historyLimit: 50,
        reportRetention: 20
      },
      secretChanges: { [secretVarId]: secretPlaintext }
    })

    // 1. Verify Git-friendly YAML files exist on disk
    expect(existsSync(join(gitFolder, 'perseid.yaml'))).toBe(true)
    expect(existsSync(join(gitFolder, '.gitignore'))).toBe(true)
    expect(existsSync(join(gitFolder, 'collections', 'commerce-api', 'collection.yaml'))).toBe(true)
    expect(existsSync(join(gitFolder, 'collections', 'commerce-api', 'create-order.yaml'))).toBe(true)
    expect(existsSync(join(gitFolder, 'collections', 'commerce-api', 'order-status', 'folder.yaml'))).toBe(true)
    expect(existsSync(join(gitFolder, 'collections', 'commerce-api', 'order-status', 'check-order.yaml'))).toBe(true)
    expect(existsSync(join(gitFolder, 'environments', 'staging.yaml'))).toBe(true)
    expect(existsSync(join(gitFolder, 'sequences', 'order-e2e.yaml'))).toBe(true)

    // 2. Verify NO secret plaintext or ciphertext ever lands in Git folder YAML
    const envYaml = await readFile(join(gitFolder, 'environments', 'staging.yaml'), 'utf8')
    expect(envYaml).toContain('apiToken')
    expect(envYaml).not.toContain(secretPlaintext)
    expect(envYaml).not.toContain('enc:')

    // 3. Verify secret decrypts cleanly from local vault & public workspace sets hasValue: true
    expect(saved.environments[0].variables[1].hasValue).toBe(true)
    const runtime = await store.getRuntimeEnvironment()
    expect(runtime.variables.get('apiToken')).toBe(secretPlaintext)

    // 4. Verify pure folder reader restores full workspace structure
    const reloaded = await readFolderWorkspace(gitFolder)
    expect(reloaded.collections).toHaveLength(1)
    expect(reloaded.collections[0].requests[0].name).toBe('Create Order')
    expect(reloaded.collections[0].folders[0].requests[0].name).toBe('Check Order')
    expect(reloaded.sequences[0].steps[1].poll?.maxAttempts).toBe(3)

    // 5. Verify CLI runs directly against Git folder & writes --html report
    const htmlOut = join(tempRoot, 'cli-report.html')
    let statusCalls = 0
    const cliOut: string[] = []
    const cliErr: string[] = []
    const exitCode = await runCli(
      ['run', '-w', gitFolder, '--sequence', 'Order E2E', '--html', htmlOut],
      {
        stdout: (line) => cliOut.push(line),
        stderr: (line) => cliErr.push(line),
        fetchRequest: async (input) => {
          const url = typeof input === 'string' ? input : input.toString()
          if (url.endsWith('/status')) {
            statusCalls += 1
            return new Response(JSON.stringify({ ready: statusCalls >= 2 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          }
          return new Response(JSON.stringify({ created: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }
    )

    expect(cliErr).toEqual([])
    expect(exitCode).toBe(0)
    expect(statusCalls).toBe(2)
    const htmlContent = await readFile(htmlOut, 'utf8')
    expect(htmlContent).toContain('<!doctype html>')
    expect(htmlContent).toContain('Order E2E')

    // 6. Verify deleting a request prunes the stale YAML file
    collection.requests = []
    await store.save({
      collections: [collection],
      environments: saved.environments,
      sequences: [seq],
      settings: saved.settings,
      secretChanges: {}
    })
    const remainingFiles = await readdir(join(gitFolder, 'collections', 'commerce-api'))
    expect(remainingFiles).not.toContain('create-order.yaml')
  })
})
