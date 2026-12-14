import { describe, expect, it } from 'vitest'
import {
  cloneCollection,
  cloneFolder,
  cloneRequest,
  createCollection,
  createFolder,
  createRequest,
  findContainer,
  findRequest,
  insertCollectionCopy,
  insertFolderCopy,
  insertRequestCopy,
  moveRequest,
  removeFolder,
  removeRequest
} from '../src/renderer/src/workspace-utils'
import { redactSecrets, REDACTED_VALUE } from '../src/main/secrets'

describe('workspace editing', () => {
  it('organizes nested folders and duplicates requests with fresh IDs', () => {
    const collection = createCollection()
    const folder = createFolder()
    const nested = createFolder()
    const request = createRequest()
    folder.folders.push(nested)
    nested.requests.push(request)
    collection.folders.push(folder)

    expect(findContainer([collection], nested.id)).toBe(nested)
    expect(findRequest([collection], request.id)).toBe(request)

    const copy = cloneRequest(request)
    insertRequestCopy([collection], request.id, copy)
    expect(nested.requests).toHaveLength(2)
    expect(copy.id).not.toBe(request.id)
    expect(copy.name).toBe(`${request.name} copy`)

    removeRequest([collection], request.id)
    expect(findRequest([collection], request.id)).toBeUndefined()
    removeFolder([collection], folder.id)
    expect(collection.folders).toHaveLength(0)
  })

  it('deep-clones folders and collections with fresh IDs and inserts copies right after originals', () => {
    const collection = createCollection()
    collection.name = 'Orders'
    const folder = createFolder()
    folder.name = 'Auth'
    const req = createRequest()
    req.name = 'Login'
    folder.requests.push(req)
    collection.folders.push(folder)

    const collections = [collection]
    const folderCopy = cloneFolder(folder)
    insertFolderCopy(collections, folder.id, folderCopy)
    expect(collection.folders).toHaveLength(2)
    expect(folderCopy.id).not.toBe(folder.id)
    expect(folderCopy.name).toBe('Auth copy')
    expect(folderCopy.requests[0].id).not.toBe(req.id)
    expect(folderCopy.requests[0].name).toBe('Login')

    const colCopy = cloneCollection(collection)
    insertCollectionCopy(collections, collection.id, colCopy)
    expect(collections).toHaveLength(2)
    expect(colCopy.id).not.toBe(collection.id)
    expect(colCopy.name).toBe('Orders copy')
    expect(colCopy.folders[0].id).not.toBe(folder.id)
    expect(colCopy.folders[0].requests[0].id).not.toBe(req.id)
  })

  it('moves requests across folders and reorders them before another request', () => {
    const colA = createCollection()
    const folderA = createFolder()
    const req1 = createRequest()
    req1.name = 'First'
    const req2 = createRequest()
    req2.name = 'Second'
    const req3 = createRequest()
    req3.name = 'Third'
    colA.requests.push(req1, req2)
    folderA.requests.push(req3)
    colA.folders.push(folderA)

    // Reorder req2 before req1
    expect(moveRequest([colA], req2.id, { beforeRequestId: req1.id })).toBe(true)
    expect(colA.requests.map((r) => r.name)).toEqual(['Second', 'First'])

    // Move req1 into folderA
    expect(moveRequest([colA], req1.id, { containerId: folderA.id })).toBe(true)
    expect(colA.requests.map((r) => r.name)).toEqual(['Second'])
    expect(folderA.requests.map((r) => r.name)).toEqual(['Third', 'First'])
  })
})

describe('secret redaction', () => {
  it('redacts every occurrence and replaces longer secrets first', () => {
    const result = redactSecrets('short=abc; long=abc123; again=abc123', ['abc', 'abc123'])
    expect(result).toBe(`short=${REDACTED_VALUE}; long=${REDACTED_VALUE}; again=${REDACTED_VALUE}`)
    expect(result).not.toContain('abc')
  })

  it('ignores empty secrets', () => {
    expect(redactSecrets('unchanged', [''])).toBe('unchanged')
  })

  it('redacts URL-encoded secret values', () => {
    const secret = 'token +/='
    const encoded = new URLSearchParams([['token', secret]]).toString()
    expect(redactSecrets(encoded, [secret])).toBe(`token=${REDACTED_VALUE}`)
  })
})
