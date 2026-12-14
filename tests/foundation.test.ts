import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createStorageEnvelope, CURRENT_STORAGE_VERSION } from '../src/shared/storage'

describe('foundation contracts', () => {
  it('wraps persisted data with the current storage version', () => {
    const envelope = createStorageEnvelope({ entries: [] })
    expect(envelope.version).toBe(CURRENT_STORAGE_VERSION)
    expect(envelope.data).toEqual({ entries: [] })
  })

  it('provides a representative OpenAPI 3.x fixture', async () => {
    const source = await readFile(resolve(process.cwd(), 'fixtures/openapi.json'), 'utf8')
    const document = JSON.parse(source) as {
      openapi: string
      paths: Record<string, Record<string, unknown>>
    }

    expect(document.openapi).toMatch(/^3\./)
    expect(Object.keys(document.paths)).toEqual(['/health', '/echo', '/users', '/users/{userId}'])
    expect(document.paths['/users'].post).toBeDefined()
    expect(document.paths['/users/{userId}'].get).toBeDefined()
  })
})
