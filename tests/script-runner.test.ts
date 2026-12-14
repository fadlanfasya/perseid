import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { runRequestScript } from '../src/main/script-runner'
import type { SecretCipher } from '../src/main/secrets'
import { WorkspaceStore } from '../src/main/workspace-store'
import { importCollectionContent } from '../src/shared/collection-import'
import type { RequestDefinition, ResponseSummary } from '../src/shared/domain'

const testRoot = resolve(process.cwd(), '.test-script-data')
let directory: string

const cipher: SecretCipher = {
  encrypt: (value) => `enc:${Buffer.from(value, 'utf8').toString('base64')}`,
  decrypt: (value) => Buffer.from(value.replace('enc:', ''), 'base64').toString('utf8')
}

const sampleRequest: RequestDefinition = {
  id: 'req-login',
  name: 'Login',
  method: 'POST',
  url: 'https://api.example.com/login',
  query: [],
  headers: [],
  auth: { type: 'none' },
  body: { type: 'none' },
  timeoutMs: 30_000
}

beforeEach(async () => {
  directory = join(testRoot, randomUUID())
  await mkdir(directory, { recursive: true })
})

afterAll(async () => {
  await rm(testRoot, { recursive: true, force: true })
})

describe('runRequestScript & WorkspaceStore.applyEnvironmentMutations', () => {
  it('extracts a Bearer token from JSON response, encrypts it as a secret, and redacts console logs', async () => {
    const response: ResponseSummary = {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': 'trace-99' },
      bodyPreview: JSON.stringify({ token: 'eyJ.super.secret', user: { id: 42 } }),
      sizeBytes: 54,
      durationMs: 18
    }

    const output = runRequestScript({
      phase: 'postResponse',
      code: `
        const data = pm.response.json();
        pm.environment.setSecret('bearerToken', data.token);
        pm.environment.set('userId', data.user.id);
        pm.environment.set('traceId', pm.response.headers.get('X-Request-Id'));
        console.log('Saved token:', data.token, 'for user', data.user.id);
      `,
      request: sampleRequest,
      response,
      variables: new Map()
    })

    expect(output.result.error).toBeUndefined()
    expect(output.result.changes).toEqual([
      { action: 'set', key: 'bearerToken', secret: true },
      { action: 'set', key: 'userId', secret: false, valuePreview: '42' },
      { action: 'set', key: 'traceId', secret: false, valuePreview: 'trace-99' }
    ])
    expect(output.result.logs[0].message).not.toContain('eyJ.super.secret')
    expect(output.result.logs[0].message).toContain('••••••••')

    // Persist into an empty WorkspaceStore — should auto-create & activate "Default" environment
    const filePath = join(directory, 'workspace.json')
    const store = new WorkspaceStore(filePath, cipher)
    const applied = await store.applyEnvironmentMutations(output.mutations)
    expect(applied.changed).toBe(true)

    const loaded = await store.load()
    expect(loaded.environments).toHaveLength(1)
    expect(loaded.environments[0].name).toBe('Default')
    expect(loaded.settings.activeEnvironmentId).toBe(loaded.environments[0].id)

    const tokenVar = loaded.environments[0].variables.find((v) => v.key === 'bearerToken')
    expect(tokenVar).toMatchObject({ key: 'bearerToken', secret: true, value: '', hasValue: true, enabled: true })

    // Verify ciphertext on disk never stores plaintext token
    const rawDisk = await readFile(filePath, 'utf8')
    expect(rawDisk).not.toContain('eyJ.super.secret')

    // Verify runtime resolves decrypted token for both {{bearerToken}} and Auth -> Bearer Token (secretsById)
    const runtime = await store.getRuntimeEnvironment()
    expect(runtime.variables.get('bearerToken')).toBe('eyJ.super.secret')
    expect(runtime.secretsById.get(tokenVar!.id)).toBe('eyJ.super.secret')
    expect(runtime.variables.get('userId')).toBe('42')

    // Updating existing secret with plain pm.environment.set() preserves its ID and encrypted secret status
    const refreshOut = runRequestScript({
      phase: 'postResponse',
      code: `pm.environment.set('bearerToken', 'eyJ.refreshed.token');`,
      request: sampleRequest,
      response,
      variables: runtime.variables,
      secretKeys: runtime.secretKeys
    })
    await store.applyEnvironmentMutations(refreshOut.mutations)
    const reloaded = await store.load()
    const updatedTokenVar = reloaded.environments[0].variables.find((v) => v.key === 'bearerToken')
    expect(updatedTokenVar?.id).toBe(tokenVar?.id)
    expect(updatedTokenVar?.secret).toBe(true)

    const refreshedRuntime = await store.getRuntimeEnvironment()
    expect(refreshedRuntime.secretsById.get(tokenVar!.id)).toBe('eyJ.refreshed.token')
  })

  it('supports pre-request variable updates and unset', () => {
    const out = runRequestScript({
      phase: 'preRequest',
      code: `
        const prev = pm.environment.get('base');
        pm.environment.set('nonce', prev + '_123');
        pm.environment.unset('stale');
      `,
      request: sampleRequest,
      variables: new Map([['base', 'abc'], ['stale', 'old']])
    })

    expect(out.result.error).toBeUndefined()
    expect(out.mutations).toEqual([
      { action: 'set', key: 'nonce', value: 'abc_123' },
      { action: 'unset', key: 'stale' }
    ])
  })

  it('aborts runaway scripts on timeout and blocks Node globals', () => {
    const timeoutOut = runRequestScript({
      phase: 'preRequest',
      code: 'while (true) {}',
      request: sampleRequest,
      variables: new Map(),
      timeoutMs: 80
    })
    expect(timeoutOut.result.error).toMatch(/timed out/i)

    const isolationOut = runRequestScript({
      phase: 'preRequest',
      code: 'pm.environment.set("hasProcess", typeof process); pm.environment.set("hasRequire", typeof require);',
      request: sampleRequest,
      variables: new Map()
    })
    expect(isolationOut.result.error).toBeUndefined()
    expect(isolationOut.mutations).toEqual([
      { action: 'set', key: 'hasProcess', value: 'undefined' },
      { action: 'set', key: 'hasRequire', value: 'undefined' }
    ])
  })

  it('imports Postman request-level prerequest and test scripts', () => {
    const postman = {
      info: {
        name: 'Auth Collection',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
      },
      item: [
        {
          name: 'Login',
          event: [
            { listen: 'prerequest', script: { exec: ['pm.environment.set("ts", String(Date.now()));'] } },
            { listen: 'test', script: { exec: ['const d = pm.response.json();', 'pm.environment.set("token", d.token);'] } }
          ],
          request: {
            method: 'POST',
            url: 'https://api.example.com/login'
          }
        }
      ]
    }

    const imported = importCollectionContent(JSON.stringify(postman))
    expect(imported.collections[0].requests[0].scripts).toEqual({
      preRequest: 'pm.environment.set("ts", String(Date.now()));',
      postResponse: 'const d = pm.response.json();\npm.environment.set("token", d.token);'
    })
  })
})
