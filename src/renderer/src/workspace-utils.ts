import type {
  Collection,
  CollectionFolder,
  Environment,
  EnvironmentVariable,
  RequestDefinition
} from '../../shared/domain'
import type { SequenceDefinition, SequenceStep } from '../../shared/testing'

export function createId(): string {
  return crypto.randomUUID()
}

export function createCollection(): Collection {
  return { id: createId(), name: 'New collection', description: '', folders: [], requests: [] }
}

export function createFolder(): CollectionFolder {
  return { id: createId(), name: 'New folder', folders: [], requests: [] }
}

export function createRequest(timeoutMs = 30_000): RequestDefinition {
  return {
    id: createId(),
    name: 'New request',
    description: '',
    method: 'GET',
    url: 'http://127.0.0.1:8787/api/health',
    query: [],
    headers: [],
    auth: { type: 'none' },
    body: { type: 'none' },
    timeoutMs
  }
}

export function createEnvironment(): Environment {
  return { id: createId(), name: 'New environment', variables: [] }
}

export function createEnvironmentVariable(): EnvironmentVariable {
  return { id: createId(), key: '', value: '', enabled: true, secret: false }
}

export function createSequence(): SequenceDefinition {
  return { id: createId(), name: 'New sequence', description: '', steps: [] }
}

export function createSequenceStep(requestId: string): SequenceStep {
  return {
    id: createId(),
    requestId,
    extractions: [],
    assertions: [{ id: createId(), source: 'status', operator: 'equals', expected: 200 }]
  }
}

export function cloneSequenceStep(step: SequenceStep): SequenceStep {
  const clone = structuredClone(step)
  clone.id = createId()
  clone.extractions = clone.extractions.map((entry) => ({ ...entry, id: createId() }))
  clone.assertions = clone.assertions.map((entry) => ({ ...entry, id: createId() }))
  if (clone.prompts) {
    clone.prompts = clone.prompts.map((entry) => ({ ...entry, id: createId() }))
  }
  return clone
}

export interface RequestWithLocation {
  request: RequestDefinition
  collectionId: string
  collectionName: string
  folderPath: string[]
}

export function flattenRequestsWithLocation(collections: Collection[]): RequestWithLocation[] {
  const items: RequestWithLocation[] = []
  const visit = (
    container: Collection | CollectionFolder,
    collectionId: string,
    collectionName: string,
    folderPath: string[]
  ) => {
    for (const request of container.requests) {
      items.push({ request, collectionId, collectionName, folderPath })
    }
    for (const folder of container.folders) {
      visit(folder, collectionId, collectionName, [...folderPath, folder.name])
    }
  }
  for (const collection of collections) {
    visit(collection, collection.id, collection.name, [])
  }
  return items
}

export function flattenRequests(collections: Collection[]): RequestDefinition[] {
  return flattenRequestsWithLocation(collections).map((entry) => entry.request)
}

export function findContainer(collections: Collection[], id: string): Collection | CollectionFolder | undefined {
  for (const collection of collections) {
    if (collection.id === id) return collection
    const folder = findFolderInFolders(collection.folders, id)
    if (folder) return folder
  }
  return undefined
}

export function findFolder(collections: Collection[], id: string): CollectionFolder | undefined {
  for (const collection of collections) {
    const folder = findFolderInFolders(collection.folders, id)
    if (folder) return folder
  }
  return undefined
}

function findFolderInFolders(folders: CollectionFolder[], id: string): CollectionFolder | undefined {
  for (const folder of folders) {
    if (folder.id === id) return folder
    const nested = findFolderInFolders(folder.folders, id)
    if (nested) return nested
  }
  return undefined
}

export function findRequest(collections: Collection[], id: string): RequestDefinition | undefined {
  for (const collection of collections) {
    const request = findRequestInContainer(collection, id)
    if (request) return request
  }
  return undefined
}

function findRequestInContainer(container: Collection | CollectionFolder, id: string): RequestDefinition | undefined {
  const request = container.requests.find((entry) => entry.id === id)
  if (request) return request
  for (const folder of container.folders) {
    const nested = findRequestInContainer(folder, id)
    if (nested) return nested
  }
  return undefined
}

export function findRequestParentId(collections: Collection[], id: string): string | undefined {
  return findRequestParent(collections, id)?.id
}

function findRequestParent(collections: Collection[], id: string): Collection | CollectionFolder | undefined {
  for (const collection of collections) {
    const parent = findRequestParentInContainer(collection, id)
    if (parent) return parent
  }
  return undefined
}

function findRequestParentInContainer(
  container: Collection | CollectionFolder,
  id: string
): Collection | CollectionFolder | undefined {
  if (container.requests.some((request) => request.id === id)) return container
  for (const folder of container.folders) {
    const parent = findRequestParentInContainer(folder, id)
    if (parent) return parent
  }
  return undefined
}

export function removeFolder(collections: Collection[], id: string): void {
  for (const collection of collections) {
    if (removeFolderFromContainer(collection, id)) return
  }
}

function removeFolderFromContainer(container: Collection | CollectionFolder, id: string): boolean {
  const index = container.folders.findIndex((folder) => folder.id === id)
  if (index >= 0) {
    container.folders.splice(index, 1)
    return true
  }
  return container.folders.some((folder) => removeFolderFromContainer(folder, id))
}

export function removeRequest(collections: Collection[], id: string): void {
  const parent = findRequestParent(collections, id)
  if (!parent) return
  const index = parent.requests.findIndex((request) => request.id === id)
  if (index >= 0) parent.requests.splice(index, 1)
}

function cloneRequestWithFreshIds(request: RequestDefinition, appendCopySuffix: boolean): RequestDefinition {
  const clone = structuredClone(request)
  clone.id = createId()
  if (appendCopySuffix) {
    clone.name = `${request.name} copy`
  }
  clone.query.forEach((entry) => { entry.id = createId() })
  clone.headers.forEach((entry) => { entry.id = createId() })
  if (clone.body.type === 'urlencoded' || clone.body.type === 'multipart') {
    clone.body.fields.forEach((entry) => { entry.id = createId() })
  }
  if (clone.examples) {
    clone.examples.forEach((entry) => { entry.id = createId() })
  }
  return clone
}

export function cloneRequest(request: RequestDefinition): RequestDefinition {
  return cloneRequestWithFreshIds(request, true)
}

function cloneFolderWithFreshIds(folder: CollectionFolder, appendCopySuffix: boolean): CollectionFolder {
  return {
    id: createId(),
    name: appendCopySuffix ? `${folder.name} copy` : folder.name,
    folders: folder.folders.map((nested) => cloneFolderWithFreshIds(nested, false)),
    requests: folder.requests.map((req) => cloneRequestWithFreshIds(req, false))
  }
}

export function cloneFolder(folder: CollectionFolder): CollectionFolder {
  return cloneFolderWithFreshIds(folder, true)
}

export function cloneCollection(collection: Collection): Collection {
  return {
    id: createId(),
    name: `${collection.name} copy`,
    ...(collection.description !== undefined ? { description: collection.description } : {}),
    folders: collection.folders.map((folder) => cloneFolderWithFreshIds(folder, false)),
    requests: collection.requests.map((req) => cloneRequestWithFreshIds(req, false))
  }
}

function findFolderParentInContainer(
  container: Collection | CollectionFolder,
  id: string
): Collection | CollectionFolder | undefined {
  if (container.folders.some((folder) => folder.id === id)) return container
  for (const folder of container.folders) {
    const parent = findFolderParentInContainer(folder, id)
    if (parent) return parent
  }
  return undefined
}

export function insertFolderCopy(collections: Collection[], originalId: string, copy: CollectionFolder): void {
  for (const collection of collections) {
    const parent = findFolderParentInContainer(collection, originalId)
    if (parent) {
      const index = parent.folders.findIndex((folder) => folder.id === originalId)
      parent.folders.splice(index + 1, 0, copy)
      return
    }
  }
}

export function insertCollectionCopy(collections: Collection[], originalId: string, copy: Collection): void {
  const index = collections.findIndex((collection) => collection.id === originalId)
  if (index < 0) return
  collections.splice(index + 1, 0, copy)
}

export function insertRequestCopy(collections: Collection[], originalId: string, copy: RequestDefinition): void {
  const parent = findRequestParent(collections, originalId)
  if (!parent) return
  const index = parent.requests.findIndex((request) => request.id === originalId)
  parent.requests.splice(index + 1, 0, copy)
}

export function moveRequest(
  collections: Collection[],
  requestId: string,
  target: { containerId?: string; beforeRequestId?: string }
): boolean {
  if (target.beforeRequestId === requestId) return false
  const sourceParent = findRequestParent(collections, requestId)
  if (!sourceParent) return false
  const sourceIndex = sourceParent.requests.findIndex((entry) => entry.id === requestId)
  if (sourceIndex < 0) return false

  let destParent: Collection | CollectionFolder | undefined
  if (target.beforeRequestId) {
    destParent = findRequestParent(collections, target.beforeRequestId)
  } else if (target.containerId) {
    destParent = findContainer(collections, target.containerId)
  }
  if (!destParent) return false

  const [moved] = sourceParent.requests.splice(sourceIndex, 1)
  if (target.beforeRequestId) {
    const destIndex = destParent.requests.findIndex((entry) => entry.id === target.beforeRequestId)
    if (destIndex >= 0) {
      destParent.requests.splice(destIndex, 0, moved)
      return true
    }
  }
  destParent.requests.push(moved)
  return true
}
