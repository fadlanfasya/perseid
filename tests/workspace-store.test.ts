import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { SecretCipher } from '../src/main/secrets'
import { WorkspaceStore } from '../src/main/workspace-store'
import { createEmptyWorkspace, CURRENT_STORAGE_VERSION } from '../src/shared/storage'
import type { HistoryEntry } from '../src/shared/domain'
import type { RunReport } from '../src/shared/testing'
import { createCollection, createEnvironment, createEnvironmentVariable, createRequest, createSequence } from '../src/renderer/src/workspace-utils'

const testRoot = resolve(process.cwd(), '.test-data')
let directory: string

const cipher: SecretCipher = {
  encrypt: (value) => `encrypted:${Buffer.from(value, 'utf8').toString('base64')}`,
  decrypt: (value) => Buffer.from(value.replace('encrypted:', ''), 'base64').toString('utf8')
}

beforeEach(async () => {
  directory = join(testRoot, randomUUID())
  await mkdir(directory, { recursive: true })
})

afterAll(async () => {
  await rm(testRoot, { recursive: true, force: true })
})

describe('WorkspaceStore', () => {
  it('returns an empty versioned workspace when no file exists', async () => {
    const store = new WorkspaceStore(join(directory, 'workspace.json'), cipher)
    await expect(store.load()).resolves.toEqual(createEmptyWorkspace())
  })

  it('persists collections, requests, environments, and settings atomically', async () => {
    const filePath = join(directory, 'workspace.json')
    const store = new WorkspaceStore(filePath, cipher)
    const workspace = createEmptyWorkspace()
    const collection = createCollection()
    collection.name = 'Fixture API'
    collection.requests.push(createRequest())
    const environment = createEnvironment()
    environment.name = 'Local'
    const sequence = createSequence()
    workspace.collections.push(collection)
    workspace.environments.push(environment)
    workspace.sequences.push(sequence)
    workspace.settings.activeEnvironmentId = environment.id

    await store.save({ ...workspace, secretChanges: {} })
    const loaded = await store.load()

    expect(loaded.collections).toEqual(workspace.collections)
    expect(loaded.environments).toEqual(workspace.environments)
    expect(loaded.sequences).toEqual(workspace.sequences)
    expect(loaded.settings.activeEnvironmentId).toBe(environment.id)
    const envelope = JSON.parse(await readFile(filePath, 'utf8')) as { version: number }
    expect(envelope.version).toBe(CURRENT_STORAGE_VERSION)
    await expect(readdir(directory)).resolves.toEqual(['workspace.json'])
  })

  it('encrypts, conceals, retains, and clears secret variables', async () => {
    const filePath = join(directory, 'workspace.json')
    const store = new WorkspaceStore(filePath, cipher)
    const workspace = createEmptyWorkspace()
    const environment = createEnvironment()
    const variable = createEnvironmentVariable()
    variable.key = 'token'
    variable.secret = true
    environment.variables.push(variable)
    workspace.environments.push(environment)
    const secret = 'perseid-super-secret-token'

    let publicWorkspace = await store.save({
      ...workspace,
      secretChanges: { [variable.id]: secret }
    })
    expect(publicWorkspace.environments[0].variables[0].value).toBe('')
    expect(publicWorkspace.environments[0].variables[0].hasValue).toBe(true)

    const source = await readFile(filePath, 'utf8')
    expect(source).not.toContain(secret)
    const envelope = JSON.parse(source) as {
      data: { environments: { variables: { encryptedValue?: string }[] }[] }
    }
    const encryptedValue = envelope.data.environments[0].variables[0].encryptedValue
    expect(encryptedValue).toBeDefined()
    expect(cipher.decrypt(encryptedValue!)).toBe(secret)

    publicWorkspace = await store.save({ ...publicWorkspace, secretChanges: {} })
    expect(publicWorkspace.environments[0].variables[0].hasValue).toBe(true)
    const retainedSource = await readFile(filePath, 'utf8')
    expect(JSON.parse(retainedSource)).toEqual(JSON.parse(source))

    publicWorkspace = await store.save({
      ...publicWorkspace,
      secretChanges: { [variable.id]: null }
    })
    expect(publicWorkspace.environments[0].variables[0].hasValue).toBe(false)
    expect(await readFile(filePath, 'utf8')).not.toContain('encryptedValue')
  })

  it('rejects unsupported storage versions and malformed IPC input', async () => {
    const filePath = join(directory, 'workspace.json')
    const store = new WorkspaceStore(filePath, cipher)
    await writeFile(filePath, JSON.stringify({ version: 99, data: createEmptyWorkspace() }), 'utf8')
    await expect(store.load()).rejects.toThrow('Unsupported workspace storage version: 99')
    await expect(store.save({})).rejects.toThrow('Invalid workspace')
  })

  it('normalizes omitted empty auth/body fields written by Go Wails builds', async () => {
    const filePath = join(directory, 'workspace.json')
    const store = new WorkspaceStore(filePath, cipher)
    const rawFromGo = {
      version: 1,
      data: {
        settings: {
          activeEnvironmentId: null,
          requestTimeoutMs: 30000,
          historyLimit: 100,
          reportRetention: 50
        },
        collections: [{
          id: 'col-1',
          name: 'API',
          folders: [{
            id: 'f-1',
            name: 'Auth',
            folders: [],
            requests: [{
              id: 'r-1',
              name: 'ApiKey Req',
              method: 'GET',
              url: 'https://example.test',
              query: [],
              headers: [],
              auth: { type: 'apiKey', key: 'X-Api-Key', placement: 'header' },
              body: { type: 'raw', format: 'json' },
              timeoutMs: 30000
            }]
          }],
          requests: []
        }],
        environments: [],
        sequences: []
      }
    }
    await writeFile(filePath, JSON.stringify(rawFromGo), 'utf8')
    const loaded = await store.load()
    const req = loaded.collections[0].folders[0].requests[0]
    expect(req.auth).toEqual({ type: 'apiKey', key: 'X-Api-Key', placement: 'header', valueSecretId: '' })
    expect(req.body).toEqual({ type: 'raw', format: 'json', content: '' })
  })

  it('resolves active environment values only in the main process', async () => {
    const store = new WorkspaceStore(join(directory, 'workspace.json'), cipher)
    const workspace = createEmptyWorkspace()
    const environment = createEnvironment()
    const plain = createEnvironmentVariable()
    plain.key = 'baseUrl'
    plain.value = 'http://localhost.test'
    const secret = createEnvironmentVariable()
    secret.key = 'token'
    secret.secret = true
    environment.variables.push(plain, secret)
    workspace.environments.push(environment)
    workspace.settings.activeEnvironmentId = environment.id
    await store.save({ ...workspace, secretChanges: { [secret.id]: 'secret-value' } })

    const runtime = await store.getRuntimeEnvironment()
    expect(runtime.variables.get('baseUrl')).toBe('http://localhost.test')
    expect(runtime.variables.get('token')).toBe('secret-value')
    expect(runtime.secretsById.get(secret.id)).toBe('secret-value')
    expect(runtime.secretValues).toContain('secret-value')
  })

  it('redacts secrets from bounded history and supports clearing history', async () => {
    const store = new WorkspaceStore(join(directory, 'workspace.json'), cipher)
    const request = createRequest()
    request.url = 'http://example.test/?token=history-secret'
    const entry: HistoryEntry = {
      id: 'run-1',
      request,
      startedAt: new Date().toISOString(),
      response: {
        status: 200,
        headers: { 'x-token': 'history-secret' },
        bodyPreview: '{"token":"history-secret"}',
        sizeBytes: 28,
        durationMs: 12
      }
    }

    await store.appendHistory(entry, 1, ['history-secret'])
    const historyPath = join(directory, 'history.json')
    const saved = await readFile(historyPath, 'utf8')
    expect(saved).not.toContain('history-secret')
    expect(await store.getHistory()).toHaveLength(1)

    await store.appendHistory({ ...entry, id: 'run-2' }, 1, ['history-secret'])
    expect(await store.getHistory()).toHaveLength(1)
    expect((await store.getHistory())[0].id).toBe('run-2')
    await store.clearHistory()
    expect(await store.getHistory()).toEqual([])
  })

  it('retains per-sequence run reports and redacts their secret values', async () => {
    const store = new WorkspaceStore(join(directory, 'workspace.json'), cipher)
    const secret = 'report-private-value'
    const makeReport = (id: string, body: string): RunReport => ({
      id,
      sequenceId: 'sequence-1',
      sequenceName: 'Private sequence',
      status: 'passed',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 8,
      steps: [{
        stepId: 'step-1',
        requestId: 'request-1',
        requestName: 'Echo',
        status: 'passed',
        durationMs: 8,
        response: { status: 200, headers: {}, bodyPreview: body, sizeBytes: body.length, durationMs: 8 },
        assertions: [],
        extractions: []
      }]
    })

    await store.appendRunReport(makeReport('run-1', secret), 2, [secret])
    await store.appendRunReport(makeReport('run-2', 'clean response'), 2, [secret])
    await store.appendRunReport(makeReport('run-3', 'another clean response'), 2, [secret])

    expect(await store.getRunReports()).toHaveLength(2)
    expect((await store.getRunReports()).map((report) => report.id)).toEqual(['run-3', 'run-2'])
    expect(await readFile(join(directory, 'run-reports.json'), 'utf8')).not.toContain(secret)
    const workspace = createEmptyWorkspace()
    workspace.settings.reportRetention = 1
    await store.save({ ...workspace, secretChanges: {} })
    expect((await store.getRunReports()).map((report) => report.id)).toEqual(['run-3'])
    await store.clearRunReports()
    expect(await store.getRunReports()).toEqual([])
  })
})
