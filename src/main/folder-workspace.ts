import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import YAML from 'yaml'
import type {
  Collection,
  CollectionFolder,
  Environment,
  HistoryEntry,
  RequestDefinition,
  WorkspaceSettings
} from '../shared/domain'
import {
  createEmptyWorkspace,
  createStorageEnvelope,
  CURRENT_STORAGE_VERSION,
  DEFAULT_WORKSPACE_SETTINGS,
  type WorkspaceData
} from '../shared/storage'
import type { RunReport, SequenceDefinition } from '../shared/testing'
import type { RuntimeEnvironment } from './http-engine'
import type { EnvironmentMutation } from './script-runner'
import type { SecretCipher } from './secrets'
import { redactHistoryEntry, redactRunReport } from './secrets'
import { validateSaveWorkspaceInput, validateWorkspaceData } from './workspace-validation'

export const FOLDER_MANIFEST_FILENAME = 'perseid.yaml'

interface FolderManifest {
  version: number
  format: 'perseid-folder'
  settings: WorkspaceSettings
  collectionsOrder?: string[]
  environmentsOrder?: string[]
  sequencesOrder?: string[]
}

interface StoredCollectionMeta {
  id: string
  name: string
  description?: string
  auth?: Collection['auth']
  headers?: Collection['headers']
  foldersOrder?: string[]
  requestsOrder?: string[]
}

interface StoredFolderMeta {
  id: string
  name: string
  auth?: CollectionFolder['auth']
  headers?: CollectionFolder['headers']
  foldersOrder?: string[]
  requestsOrder?: string[]
}

interface StoredYamlEnvVariable {
  id: string
  key: string
  value?: string
  enabled: boolean
  secret: boolean
}

interface StoredYamlEnvironment {
  id: string
  name: string
  variables: StoredYamlEnvVariable[]
}

export interface GitFolderInspection {
  folderPath: string
  hasManifest: boolean
  isEmpty: boolean
  isGitRepo: boolean
  branch?: string
  changedFiles?: number
}

const RESERVED_SLUGS = new Set(['collection', 'folder', 'perseid', 'index'])

function toSlug(name: string, fallback: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  const slug = base || fallback
  return RESERVED_SLUGS.has(slug) ? `${slug}-item` : slug
}

function allocateUniqueName(base: string, used: Set<string>): string {
  let candidate = base
  let index = 2
  while (used.has(candidate)) {
    candidate = `${base}-${index}`
    index += 1
  }
  used.add(candidate)
  return candidate
}

function sortByOrder<T extends { id: string; name: string }>(items: T[], order?: string[]): T[] {
  if (!order || order.length === 0) {
    return [...items].sort((a, b) => a.name.localeCompare(b.name))
  }
  const indexMap = new Map(order.map((id, idx) => [id, idx]))
  return [...items].sort((a, b) => {
    const ai = indexMap.get(a.id)
    const bi = indexMap.get(b.id)
    if (ai !== undefined && bi !== undefined) return ai - bi
    if (ai !== undefined) return -1
    if (bi !== undefined) return 1
    return a.name.localeCompare(b.name)
  })
}

function stringifyYaml(data: unknown): string {
  return YAML.stringify(data, { lineWidth: 120, indent: 2 })
}

function isYamlFile(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.yaml') || lower.endsWith('.yml')
}

async function writeTextIfChanged(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  try {
    const existing = await readFile(filePath, 'utf8')
    if (existing === content) return
  } catch {
    // File does not exist yet
  }
  const tempPath = join(dirname(filePath), `.${randomUUID()}.tmp`)
  try {
    await writeFile(tempPath, content, 'utf8')
    await rename(tempPath, filePath)
  } finally {
    await rm(tempPath, { force: true })
  }
}

async function pruneUnwrittenYaml(rootDir: string, writtenFiles: Set<string>): Promise<void> {
  if (!existsSync(rootDir)) return
  const entries = await readdir(rootDir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      await pruneUnwrittenYaml(fullPath, writtenFiles)
      const remaining = await readdir(fullPath)
      if (remaining.length === 0) {
        await rm(fullPath, { recursive: true, force: true })
      }
    } else if (entry.isFile() && isYamlFile(entry.name)) {
      if (!writtenFiles.has(resolve(fullPath))) {
        await rm(fullPath, { force: true })
      }
    }
  }
}

async function readFolderTree(folderDir: string): Promise<CollectionFolder | null> {
  const metaPath = join(folderDir, 'folder.yaml')
  if (!existsSync(metaPath)) return null
  const meta = YAML.parse(await readFile(metaPath, 'utf8')) as StoredFolderMeta
  if (!meta || typeof meta !== 'object' || typeof meta.id !== 'string') return null

  const entries = await readdir(folderDir, { withFileTypes: true })
  const folders: CollectionFolder[] = []
  const requests: RequestDefinition[] = []

  for (const entry of entries) {
    const fullPath = join(folderDir, entry.name)
    if (entry.isDirectory()) {
      const nested = await readFolderTree(fullPath)
      if (nested) folders.push(nested)
    } else if (entry.isFile() && isYamlFile(entry.name) && entry.name.toLowerCase() !== 'folder.yaml') {
      const parsed = YAML.parse(await readFile(fullPath, 'utf8')) as RequestDefinition
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
        requests.push(parsed)
      }
    }
  }

  return {
    id: meta.id,
    name: meta.name ?? 'Folder',
    ...(meta.auth ? { auth: meta.auth } : {}),
    ...(meta.headers ? { headers: meta.headers } : {}),
    folders: sortByOrder(folders, meta.foldersOrder),
    requests: sortByOrder(requests, meta.requestsOrder)
  }
}

async function readCollectionDir(colDir: string): Promise<Collection | null> {
  const metaPath = join(colDir, 'collection.yaml')
  if (!existsSync(metaPath)) return null
  const meta = YAML.parse(await readFile(metaPath, 'utf8')) as StoredCollectionMeta
  if (!meta || typeof meta !== 'object' || typeof meta.id !== 'string') return null

  const entries = await readdir(colDir, { withFileTypes: true })
  const folders: CollectionFolder[] = []
  const requests: RequestDefinition[] = []

  for (const entry of entries) {
    const fullPath = join(colDir, entry.name)
    if (entry.isDirectory()) {
      const nested = await readFolderTree(fullPath)
      if (nested) folders.push(nested)
    } else if (entry.isFile() && isYamlFile(entry.name) && entry.name.toLowerCase() !== 'collection.yaml') {
      const parsed = YAML.parse(await readFile(fullPath, 'utf8')) as RequestDefinition
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
        requests.push(parsed)
      }
    }
  }

  return {
    id: meta.id,
    name: meta.name ?? 'Collection',
    ...(meta.description !== undefined ? { description: meta.description } : {}),
    ...(meta.auth ? { auth: meta.auth } : {}),
    ...(meta.headers ? { headers: meta.headers } : {}),
    folders: sortByOrder(folders, meta.foldersOrder),
    requests: sortByOrder(requests, meta.requestsOrder)
  }
}

async function writeFolderTree(
  folderDir: string,
  folder: CollectionFolder,
  writtenFiles: Set<string>
): Promise<void> {
  await mkdir(folderDir, { recursive: true })
  const meta: StoredFolderMeta = {
    id: folder.id,
    name: folder.name,
    ...(folder.auth ? { auth: folder.auth } : {}),
    ...(folder.headers && folder.headers.length > 0 ? { headers: folder.headers } : {}),
    ...(folder.folders.length > 0 ? { foldersOrder: folder.folders.map((entry) => entry.id) } : {}),
    ...(folder.requests.length > 0 ? { requestsOrder: folder.requests.map((entry) => entry.id) } : {})
  }
  const metaPath = join(folderDir, 'folder.yaml')
  await writeTextIfChanged(metaPath, stringifyYaml(meta))
  writtenFiles.add(resolve(metaPath))

  const usedFileNames = new Set<string>()
  for (const req of folder.requests) {
    const slug = allocateUniqueName(toSlug(req.name, 'request'), usedFileNames)
    const reqPath = join(folderDir, `${slug}.yaml`)
    await writeTextIfChanged(reqPath, stringifyYaml(req))
    writtenFiles.add(resolve(reqPath))
  }

  const usedDirNames = new Set<string>()
  for (const sub of folder.folders) {
    const slug = allocateUniqueName(toSlug(sub.name, 'folder'), usedDirNames)
    await writeFolderTree(join(folderDir, slug), sub, writtenFiles)
  }
}

async function writeCollectionDir(
  colDir: string,
  collection: Collection,
  writtenFiles: Set<string>
): Promise<void> {
  await mkdir(colDir, { recursive: true })
  const meta: StoredCollectionMeta = {
    id: collection.id,
    name: collection.name,
    ...(collection.description !== undefined ? { description: collection.description } : {}),
    ...(collection.auth ? { auth: collection.auth } : {}),
    ...(collection.headers && collection.headers.length > 0 ? { headers: collection.headers } : {}),
    ...(collection.folders.length > 0 ? { foldersOrder: collection.folders.map((entry) => entry.id) } : {}),
    ...(collection.requests.length > 0 ? { requestsOrder: collection.requests.map((entry) => entry.id) } : {})
  }
  const metaPath = join(colDir, 'collection.yaml')
  await writeTextIfChanged(metaPath, stringifyYaml(meta))
  writtenFiles.add(resolve(metaPath))

  const usedFileNames = new Set<string>()
  for (const req of collection.requests) {
    const slug = allocateUniqueName(toSlug(req.name, 'request'), usedFileNames)
    const reqPath = join(colDir, `${slug}.yaml`)
    await writeTextIfChanged(reqPath, stringifyYaml(req))
    writtenFiles.add(resolve(reqPath))
  }

  const usedDirNames = new Set<string>()
  for (const sub of collection.folders) {
    const slug = allocateUniqueName(toSlug(sub.name, 'folder'), usedDirNames)
    await writeFolderTree(join(colDir, slug), sub, writtenFiles)
  }
}

export async function readFolderWorkspace(folderPath: string): Promise<WorkspaceData> {
  const rootDir = resolve(folderPath)
  const manifestPath = join(rootDir, FOLDER_MANIFEST_FILENAME)
  if (!existsSync(manifestPath)) {
    return createEmptyWorkspace()
  }

  const manifest = YAML.parse(await readFile(manifestPath, 'utf8')) as FolderManifest
  if (!manifest || typeof manifest !== 'object' || manifest.format !== 'perseid-folder') {
    throw new Error(`Invalid Git workspace manifest at ${manifestPath}.`)
  }
  if (manifest.version !== CURRENT_STORAGE_VERSION) {
    throw new Error(`Unsupported Perseid folder workspace version: ${String(manifest.version)}.`)
  }

  const collectionsDir = join(rootDir, 'collections')
  const collections: Collection[] = []
  if (existsSync(collectionsDir)) {
    const entries = await readdir(collectionsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const col = await readCollectionDir(join(collectionsDir, entry.name))
      if (col) collections.push(col)
    }
  }

  const environmentsDir = join(rootDir, 'environments')
  const environments: Environment[] = []
  if (existsSync(environmentsDir)) {
    const entries = await readdir(environmentsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !isYamlFile(entry.name)) continue
      const parsed = YAML.parse(await readFile(join(environmentsDir, entry.name), 'utf8')) as StoredYamlEnvironment
      if (!parsed || typeof parsed !== 'object' || typeof parsed.id !== 'string') continue
      environments.push({
        id: parsed.id,
        name: parsed.name ?? 'Environment',
        variables: (Array.isArray(parsed.variables) ? parsed.variables : []).map((v) => ({
          id: v.id,
          key: v.key,
          value: v.secret ? '' : (v.value ?? ''),
          enabled: Boolean(v.enabled),
          secret: Boolean(v.secret)
        }))
      })
    }
  }

  const sequencesDir = join(rootDir, 'sequences')
  const sequences: SequenceDefinition[] = []
  if (existsSync(sequencesDir)) {
    const entries = await readdir(sequencesDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile() || !isYamlFile(entry.name)) continue
      const parsed = YAML.parse(await readFile(join(sequencesDir, entry.name), 'utf8')) as SequenceDefinition
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string') {
        sequences.push(parsed)
      }
    }
  }

  const data: WorkspaceData = {
    settings: {
      ...DEFAULT_WORKSPACE_SETTINGS,
      ...(manifest.settings ?? {})
    },
    collections: sortByOrder(collections, manifest.collectionsOrder),
    environments: sortByOrder(environments, manifest.environmentsOrder),
    sequences: sortByOrder(sequences, manifest.sequencesOrder)
  }

  validateWorkspaceData(data)
  return data
}

export async function writeFolderWorkspace(folderPath: string, data: WorkspaceData): Promise<void> {
  const rootDir = resolve(folderPath)
  await mkdir(rootDir, { recursive: true })

  // Ensure .gitignore exists to prevent accidental commits of local secret/env files
  const gitignorePath = join(rootDir, '.gitignore')
  if (!existsSync(gitignorePath)) {
    await writeTextIfChanged(
      gitignorePath,
      [
        '# Perseid local secrets, history, and run reports (never commit)',
        '.perseid-local/',
        '*.local.env',
        '*.local.json',
        ''
      ].join('\n')
    )
  }

  const manifest: FolderManifest = {
    version: CURRENT_STORAGE_VERSION,
    format: 'perseid-folder',
    settings: data.settings,
    ...(data.collections.length > 0 ? { collectionsOrder: data.collections.map((c) => c.id) } : {}),
    ...(data.environments.length > 0 ? { environmentsOrder: data.environments.map((e) => e.id) } : {}),
    ...(data.sequences.length > 0 ? { sequencesOrder: data.sequences.map((s) => s.id) } : {})
  }
  await writeTextIfChanged(join(rootDir, FOLDER_MANIFEST_FILENAME), stringifyYaml(manifest))

  const collectionsDir = join(rootDir, 'collections')
  const writtenCollectionFiles = new Set<string>()
  const usedColDirs = new Set<string>()
  for (const collection of data.collections) {
    const slug = allocateUniqueName(toSlug(collection.name, 'collection'), usedColDirs)
    await writeCollectionDir(join(collectionsDir, slug), collection, writtenCollectionFiles)
  }
  await pruneUnwrittenYaml(collectionsDir, writtenCollectionFiles)

  const environmentsDir = join(rootDir, 'environments')
  const writtenEnvFiles = new Set<string>()
  const usedEnvFiles = new Set<string>()
  for (const env of data.environments) {
    const slug = allocateUniqueName(toSlug(env.name, 'environment'), usedEnvFiles)
    const envPath = join(environmentsDir, `${slug}.yaml`)
    const sanitized: StoredYamlEnvironment = {
      id: env.id,
      name: env.name,
      variables: env.variables.map((v) =>
        v.secret
          ? { id: v.id, key: v.key, enabled: v.enabled, secret: true }
          : { id: v.id, key: v.key, value: v.value, enabled: v.enabled, secret: false }
      )
    }
    await writeTextIfChanged(envPath, stringifyYaml(sanitized))
    writtenEnvFiles.add(resolve(envPath))
  }
  await pruneUnwrittenYaml(environmentsDir, writtenEnvFiles)

  const sequencesDir = join(rootDir, 'sequences')
  const writtenSeqFiles = new Set<string>()
  const usedSeqFiles = new Set<string>()
  for (const seq of data.sequences) {
    const slug = allocateUniqueName(toSlug(seq.name, 'sequence'), usedSeqFiles)
    const seqPath = join(sequencesDir, `${slug}.yaml`)
    await writeTextIfChanged(seqPath, stringifyYaml(seq))
    writtenSeqFiles.add(resolve(seqPath))
  }
  await pruneUnwrittenYaml(sequencesDir, writtenSeqFiles)
}

function runGitCommand(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolvePromise) => {
    execFile('git', args, { cwd, timeout: 2000, windowsHide: true }, (error, stdout) => {
      if (error) {
        resolvePromise(null)
        return
      }
      resolvePromise(stdout.trim())
    })
  })
}

export async function inspectGitFolder(folderPath: string): Promise<GitFolderInspection> {
  const rootDir = resolve(folderPath)
  const hasManifest = existsSync(join(rootDir, FOLDER_MANIFEST_FILENAME))
  let isEmpty = true
  try {
    const entries = await readdir(rootDir)
    isEmpty = entries.filter((name) => name !== '.git' && name !== '.DS_Store').length === 0
  } catch {
    isEmpty = true
  }

  let isGitRepo = false
  let branch: string | undefined
  let changedFiles: number | undefined
  try {
    const info = await stat(rootDir)
    if (info.isDirectory()) {
      const detectedBranch = await runGitCommand(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD'])
      if (detectedBranch) {
        isGitRepo = true
        branch = detectedBranch
        const statusOut = await runGitCommand(rootDir, ['status', '--porcelain', '--', '.'])
        if (statusOut !== null) {
          changedFiles = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0
        }
      }
    }
  } catch {
    // Ignore git inspection failures
  }

  return {
    folderPath: rootDir,
    hasManifest,
    isEmpty,
    isGitRepo,
    ...(branch ? { branch } : {}),
    ...(changedFiles !== undefined ? { changedFiles } : {})
  }
}

export function vaultDirectoryForFolder(userDataDir: string, folderPath: string): string {
  const normalized = resolve(folderPath).toLowerCase()
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16)
  return join(userDataDir, 'folder-vaults', hash)
}

export class FolderWorkspaceStore {
  private writeQueue: Promise<void> = Promise.resolve()
  private historyQueue: Promise<void> = Promise.resolve()
  private reportsQueue: Promise<void> = Promise.resolve()
  private readonly secretsFilePath: string
  private readonly historyFilePath: string
  private readonly reportsFilePath: string

  constructor(
    public readonly folderPath: string,
    vaultDir: string,
    private readonly cipher: SecretCipher
  ) {
    this.secretsFilePath = join(vaultDir, 'secrets.json')
    this.historyFilePath = join(vaultDir, 'history.json')
    this.reportsFilePath = join(vaultDir, 'run-reports.json')
  }

  async load(): Promise<WorkspaceData> {
    await this.writeQueue
    const [workspace, secretMap] = await Promise.all([
      readFolderWorkspace(this.folderPath),
      this.readSecretVault()
    ])
    return this.attachSecretFlags(workspace, secretMap)
  }

  save(input: unknown): Promise<WorkspaceData> {
    const result = this.writeQueue.then(() => this.saveNow(input))
    this.writeQueue = result.then(() => undefined, () => undefined)
    return result
  }

  async getRuntimeEnvironment(): Promise<RuntimeEnvironment> {
    await this.writeQueue
    const [workspace, secretMap] = await Promise.all([
      readFolderWorkspace(this.folderPath),
      this.readSecretVault()
    ])
    const environment = workspace.environments.find(
      (entry) => entry.id === workspace.settings.activeEnvironmentId
    )
    const variables = new Map<string, string>()
    const secretsById = new Map<string, string>()
    const secretKeys = new Set<string>()
    const secretValues = new Set<string>()

    for (const variable of environment?.variables ?? []) {
      if (variable.secret && variable.key) secretKeys.add(variable.key)
      if (!variable.enabled) continue
      if (variable.secret) {
        const encrypted = secretMap[variable.id]
        if (!encrypted) continue
        const value = this.cipher.decrypt(encrypted)
        variables.set(variable.key, value)
        secretsById.set(variable.id, value)
        if (value) secretValues.add(value)
      } else {
        variables.set(variable.key, variable.value)
      }
    }

    return {
      variables,
      secretsById,
      secretKeys,
      secretValues: [...secretValues],
      historyLimit: workspace.settings.historyLimit
    }
  }

  applyEnvironmentMutations(mutations: EnvironmentMutation[]): Promise<{ changed: boolean; environmentName?: string }> {
    if (mutations.length === 0) return Promise.resolve({ changed: false })
    const result = this.writeQueue.then(() => this.applyEnvironmentMutationsNow(mutations))
    this.writeQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private async applyEnvironmentMutationsNow(
    mutations: EnvironmentMutation[]
  ): Promise<{ changed: boolean; environmentName?: string }> {
    const [workspace, secretMap] = await Promise.all([
      readFolderWorkspace(this.folderPath),
      this.readSecretVault()
    ])
    let environment = workspace.environments.find(
      (entry) => entry.id === workspace.settings.activeEnvironmentId
    )

    let folderChanged = false
    let secretsChanged = false
    if (!environment) {
      const hasSet = mutations.some((mutation) => mutation.action === 'set')
      if (!hasSet) return { changed: false }
      if (workspace.environments.length === 1) {
        environment = workspace.environments[0]
      } else {
        environment = workspace.environments.find((entry) => entry.name === 'Default')
        if (!environment) {
          environment = { id: randomUUID(), name: 'Default', variables: [] }
          workspace.environments.push(environment)
        }
      }
      workspace.settings.activeEnvironmentId = environment.id
      folderChanged = true
    }

    for (const mutation of mutations) {
      if (mutation.action === 'unset') {
        const removed = environment.variables.filter((entry) => entry.key === mutation.key)
        if (removed.length > 0) {
          for (const item of removed) {
            if (Object.hasOwn(secretMap, item.id)) {
              delete secretMap[item.id]
              secretsChanged = true
            }
          }
          environment.variables = environment.variables.filter((entry) => entry.key !== mutation.key)
          folderChanged = true
        }
        continue
      }

      const rawValue = mutation.value ?? ''
      const existing = environment.variables.find((entry) => entry.key === mutation.key)
      if (existing) {
        const isSecret = mutation.secret !== undefined ? mutation.secret : existing.secret
        if (!existing.enabled || existing.secret !== isSecret) folderChanged = true
        existing.enabled = true
        existing.secret = isSecret
        if (isSecret) {
          existing.value = ''
          if (rawValue) {
            secretMap[existing.id] = this.cipher.encrypt(rawValue)
          } else {
            delete secretMap[existing.id]
          }
          secretsChanged = true
        } else {
          if (existing.value !== rawValue) folderChanged = true
          existing.value = rawValue
          if (Object.hasOwn(secretMap, existing.id)) {
            delete secretMap[existing.id]
            secretsChanged = true
          }
        }
      } else {
        const id = randomUUID()
        const isSecret = mutation.secret === true
        environment.variables.push({
          id,
          key: mutation.key,
          value: isSecret ? '' : rawValue,
          enabled: true,
          secret: isSecret
        })
        if (isSecret && rawValue) {
          secretMap[id] = this.cipher.encrypt(rawValue)
          secretsChanged = true
        }
        folderChanged = true
      }
    }

    if (folderChanged) {
      await writeFolderWorkspace(this.folderPath, workspace)
    }
    if (secretsChanged) {
      await this.writeAtomicJson(this.secretsFilePath, { secrets: secretMap })
    }
    return { changed: folderChanged || secretsChanged, environmentName: environment.name }
  }

  getHistory(): Promise<HistoryEntry[]> {
    const result = this.historyQueue.then(async () => {
      const workspace = await readFolderWorkspace(this.folderPath)
      const entries = await this.readHistory()
      return entries.slice(0, workspace.settings.historyLimit)
    })
    this.historyQueue = result.then(() => undefined, () => undefined)
    return result
  }

  appendHistory(entry: HistoryEntry, limit: number, secrets: Iterable<string>): Promise<HistoryEntry[]> {
    const result = this.historyQueue.then(async () => {
      if (limit <= 0) {
        await this.writeAtomicJson(this.historyFilePath, { entries: [] })
        return []
      }
      const entries = [redactHistoryEntry(entry, secrets), ...(await this.readHistory())].slice(0, limit)
      await this.writeAtomicJson(this.historyFilePath, { entries })
      return entries
    })
    this.historyQueue = result.then(() => undefined, () => undefined)
    return result
  }

  clearHistory(): Promise<void> {
    const result = this.historyQueue.then(() => this.writeAtomicJson(this.historyFilePath, { entries: [] }))
    this.historyQueue = result.then(() => undefined, () => undefined)
    return result
  }

  getRunReports(): Promise<RunReport[]> {
    const result = this.reportsQueue.then(async () => {
      const [workspace, reports] = await Promise.all([
        readFolderWorkspace(this.folderPath),
        this.readRunReports()
      ])
      const counts = new Map<string, number>()
      return reports.filter((report) => {
        const count = counts.get(report.sequenceId) ?? 0
        if (count >= workspace.settings.reportRetention) return false
        counts.set(report.sequenceId, count + 1)
        return true
      })
    })
    this.reportsQueue = result.then(() => undefined, () => undefined)
    return result
  }

  appendRunReport(report: RunReport, retention: number, secrets: Iterable<string>): Promise<RunReport[]> {
    const result = this.reportsQueue.then(async () => {
      const reports = [redactRunReport(report, secrets), ...(await this.readRunReports())]
      const counts = new Map<string, number>()
      const retained = retention <= 0 ? [] : reports.filter((entry) => {
        const count = counts.get(entry.sequenceId) ?? 0
        if (count >= retention) return false
        counts.set(entry.sequenceId, count + 1)
        return true
      })
      await this.writeAtomicJson(this.reportsFilePath, { reports: retained })
      return retained
    })
    this.reportsQueue = result.then(() => undefined, () => undefined)
    return result
  }

  clearRunReports(): Promise<void> {
    const result = this.reportsQueue.then(() => this.writeAtomicJson(this.reportsFilePath, { reports: [] }))
    this.reportsQueue = result.then(() => undefined, () => undefined)
    return result
  }

  async seedEncryptedSecrets(secretsByVarId: Record<string, string>): Promise<void> {
    const current = await this.readSecretVault()
    const merged = { ...current, ...secretsByVarId }
    await this.writeAtomicJson(this.secretsFilePath, { secrets: merged })
  }

  private attachSecretFlags(workspace: WorkspaceData, secretMap: Record<string, string>): WorkspaceData {
    return {
      ...workspace,
      environments: workspace.environments.map((env) => ({
        ...env,
        variables: env.variables.map((v) => ({
          ...v,
          value: v.secret ? '' : v.value,
          ...(v.secret ? { hasValue: Boolean(secretMap[v.id]) } : {})
        }))
      }))
    }
  }

  private async saveNow(input: unknown): Promise<WorkspaceData> {
    validateSaveWorkspaceInput(input)
    const secretMap = await this.readSecretVault()
    const activeSecretIds = new Set<string>()

    for (const env of input.environments) {
      for (const variable of env.variables) {
        if (!variable.secret) continue
        activeSecretIds.add(variable.id)
        if (Object.hasOwn(input.secretChanges, variable.id)) {
          const change = input.secretChanges[variable.id]
          if (change) {
            secretMap[variable.id] = this.cipher.encrypt(change)
          } else {
            delete secretMap[variable.id]
          }
        }
      }
    }
    // Prune secrets belonging to deleted variables
    for (const id of Object.keys(secretMap)) {
      if (!activeSecretIds.has(id)) {
        delete secretMap[id]
      }
    }

    const cleanData: WorkspaceData = {
      settings: input.settings,
      collections: input.collections,
      environments: input.environments.map((env) => ({
        id: env.id,
        name: env.name,
        variables: env.variables.map((v) => ({
          id: v.id,
          key: v.key,
          value: v.secret ? '' : v.value,
          enabled: v.enabled,
          secret: v.secret
        }))
      })),
      sequences: input.sequences
    }

    await Promise.all([
      writeFolderWorkspace(this.folderPath, cleanData),
      this.writeAtomicJson(this.secretsFilePath, { secrets: secretMap })
    ])

    return this.attachSecretFlags(cleanData, secretMap)
  }

  private async readSecretVault(): Promise<Record<string, string>> {
    try {
      const source = await readFile(this.secretsFilePath, 'utf8')
      const parsed = JSON.parse(source) as { data?: { secrets?: Record<string, string> } }
      const map = parsed?.data?.secrets
      if (map && typeof map === 'object' && !Array.isArray(map)) {
        return { ...map }
      }
      return {}
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
  }

  private async readHistory(): Promise<HistoryEntry[]> {
    try {
      const source = await readFile(this.historyFilePath, 'utf8')
      const parsed = JSON.parse(source) as { data?: { entries?: HistoryEntry[] } }
      return Array.isArray(parsed?.data?.entries) ? parsed.data.entries : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async readRunReports(): Promise<RunReport[]> {
    try {
      const source = await readFile(this.reportsFilePath, 'utf8')
      const parsed = JSON.parse(source) as { data?: { reports?: RunReport[] } }
      return Array.isArray(parsed?.data?.reports) ? parsed.data.reports : []
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async writeAtomicJson<T>(filePath: string, data: T): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true })
    const temporaryPath = join(dirname(filePath), `${randomUUID()}.tmp`)
    try {
      await writeFile(temporaryPath, `${JSON.stringify(createStorageEnvelope(data), null, 2)}\n`, 'utf8')
      await rename(temporaryPath, filePath)
    } finally {
      await rm(temporaryPath, { force: true })
    }
  }
}
