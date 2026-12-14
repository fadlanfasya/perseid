import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { validateSaveWorkspaceInput } from '../src/main/workspace-validation'
import { importCollectionContent } from '../src/shared/collection-import'
import type { Collection } from '../src/shared/domain'

function assertValidForWorkspaceSave(collections: Collection[]) {
  validateSaveWorkspaceInput({
    collections,
    environments: [],
    sequences: [],
    settings: {
      activeEnvironmentId: null,
      requestTimeoutMs: 30_000,
      historyLimit: 100,
      reportRetention: 20
    },
    secretChanges: {}
  })
}

describe('importCollectionContent', () => {
  it('imports Postman v2.1 collections with folders, headers, query params, bodies, and auth warnings', () => {
    const postman = {
      info: {
        _postman_id: 'pm-123',
        name: 'Billing API',
        description: 'Invoices and customers',
        schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json'
      },
      event: [{ listen: 'prerequest', script: { exec: ['console.log(1)'] } }],
      item: [
        {
          name: 'Health Check',
          request: {
            method: 'GET',
            url: {
              raw: 'https://api.example.com/health?verbose=true&debug=0',
              query: [
                { key: 'verbose', value: 'true' },
                { key: 'debug', value: '0', disabled: true }
              ]
            },
            header: [
              { key: 'Accept', value: 'application/json' },
              { key: 'X-Unused', value: '1', disabled: true }
            ]
          }
        },
        {
          name: 'Customers',
          item: [
            {
              name: 'Create Customer',
              request: {
                method: 'POST',
                url: 'https://api.example.com/customers',
                auth: {
                  type: 'bearer',
                  bearer: [{ key: 'token', value: 'plaintext-ignored' }]
                },
                body: {
                  mode: 'raw',
                  raw: '{"name":"Ada"}',
                  options: { raw: { language: 'json' } }
                }
              }
            },
            {
              name: 'Upload Avatar',
              request: {
                method: 'POST',
                url: 'https://api.example.com/customers/avatar',
                body: {
                  mode: 'formdata',
                  formdata: [
                    { key: 'label', value: 'main', type: 'text' },
                    { key: 'file', src: '/tmp/avatar.png', type: 'file' }
                  ]
                }
              }
            }
          ]
        }
      ]
    }

    const result = importCollectionContent(JSON.stringify(postman), { defaultTimeoutMs: 15_000 })
    expect(result.format).toBe('postman')
    expect(result.collections).toHaveLength(1)
    expect(result.folderCount).toBe(1)
    expect(result.requestCount).toBe(3)
    expect(result.warnings.length).toBeGreaterThanOrEqual(2)

    const [collection] = result.collections
    expect(collection.name).toBe('Billing API')
    expect(collection.description).toBe('Invoices and customers')
    expect(collection.requests[0].url).toBe('https://api.example.com/health')
    expect(collection.requests[0].query).toHaveLength(2)
    expect(collection.requests[0].query[0]).toMatchObject({ key: 'verbose', value: 'true', enabled: true })
    expect(collection.requests[0].query[1]).toMatchObject({ key: 'debug', value: '0', enabled: false })
    expect(collection.requests[0].headers[1].enabled).toBe(false)
    expect(collection.requests[0].timeoutMs).toBe(15_000)

    const createCustomer = collection.folders[0].requests[0]
    expect(createCustomer.method).toBe('POST')
    expect(createCustomer.body).toEqual({ type: 'raw', format: 'json', content: '{"name":"Ada"}' })
    expect(createCustomer.auth).toEqual({ type: 'bearer', tokenSecretId: '' })

    const uploadAvatar = collection.folders[0].requests[1]
    expect(uploadAvatar.body.type).toBe('multipart')
    if (uploadAvatar.body.type === 'multipart') {
      expect(uploadAvatar.body.fields).toHaveLength(2)
      expect(uploadAvatar.body.fields[1]).toMatchObject({ type: 'file', key: 'file', filePath: '/tmp/avatar.png' })
    }

    expect(() => assertValidForWorkspaceSave(result.collections)).not.toThrow()
  })

  it('imports the project OpenAPI 3.1 fixture JSON with server URLs, path variables, and examples', () => {
    const fixtureText = readFileSync(join(process.cwd(), 'fixtures', 'openapi.json'), 'utf8')
    const result = importCollectionContent(fixtureText)

    expect(result.format).toBe('openapi')
    expect(result.requestCount).toBe(6)
    expect(result.collections[0].name).toBe('Perseid Fixture API')

    const requests = result.collections[0].requests
    const health = requests.find((req) => req.name === 'Check API health')
    expect(health?.url).toBe('http://127.0.0.1:8787/api/health')

    const createUser = requests.find((req) => req.name === 'Create a user')
    expect(createUser?.method).toBe('POST')
    expect(createUser?.body.type).toBe('raw')
    if (createUser?.body.type === 'raw') {
      expect(createUser.body.format).toBe('json')
      expect(JSON.parse(createUser.body.content)).toEqual({
        name: 'Katherine Johnson',
        email: 'katherine@example.test'
      })
    }

    const getUser = requests.find((req) => req.name === 'Get a user by ID')
    expect(getUser?.url).toBe('http://127.0.0.1:8787/api/users/{{userId}}')

    expect(() => assertValidForWorkspaceSave(result.collections)).not.toThrow()
  })

  it('imports OpenAPI 3.0 YAML specs and groups tagged operations into folders', () => {
    const yamlSpec = `
openapi: 3.0.3
info:
  title: Inventory YAML API
  version: 1.0.0
servers:
  - url: https://inventory.example.com/v1
paths:
  /items:
    get:
      tags:
        - Items
      parameters:
        - name: limit
          in: query
          required: true
          schema:
            type: integer
            default: 25
        - name: X-Trace
          in: header
          schema:
            type: string
      responses:
        '200':
          description: ok
`
    const result = importCollectionContent(yamlSpec, { nameOverride: 'Custom Inventory' })
    expect(result.format).toBe('openapi')
    expect(result.collections[0].name).toBe('Custom Inventory')
    expect(result.folderCount).toBe(1)
    expect(result.requestCount).toBe(1)

    const itemsFolder = result.collections[0].folders[0]
    expect(itemsFolder.name).toBe('Items')
    expect(itemsFolder.requests[0].name).toBe('GET /items')
    expect(itemsFolder.requests[0].url).toBe('https://inventory.example.com/v1/items')
    expect(itemsFolder.requests[0].query[0]).toMatchObject({ key: 'limit', value: '25', enabled: true })
    expect(itemsFolder.requests[0].headers[0]).toMatchObject({ key: 'X-Trace', enabled: false })

    expect(() => assertValidForWorkspaceSave(result.collections)).not.toThrow()
  })

  it('imports native Perseid collections with fresh IDs and clamped timeouts', () => {
    const nativeCollection = {
      id: 'old-col-id',
      name: 'Local Services',
      folders: [],
      requests: [
        {
          id: 'old-req-id',
          name: 'Ping',
          method: 'GET',
          url: 'http://127.0.0.1:8787/api/health',
          query: [],
          headers: [],
          auth: { type: 'none' },
          body: { type: 'none' },
          timeoutMs: 10
        }
      ]
    }

    const result = importCollectionContent(JSON.stringify(nativeCollection))
    expect(result.format).toBe('perseid')
    expect(result.collections[0].id).not.toBe('old-col-id')
    expect(result.collections[0].requests[0].id).not.toBe('old-req-id')
    expect(result.collections[0].requests[0].timeoutMs).toBe(1_000)

    expect(() => assertValidForWorkspaceSave(result.collections)).not.toThrow()
  })

  it('throws clear errors on empty, malformed, or unrecognized input', () => {
    expect(() => importCollectionContent('   ')).toThrow(/paste or choose/i)
    expect(() => importCollectionContent('{"hello":"world"}')).toThrow(/unrecognized collection format/i)
    expect(() => importCollectionContent('::not:valid:yaml: [')).toThrow(/neither valid JSON nor valid YAML/i)
  })
})
