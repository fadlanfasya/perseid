import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Environment, EnvironmentVariable, HistoryEntry } from '../shared/domain'
import {
  createEmptyWorkspace,
  createStorageEnvelope,
  CURRENT_STORAGE_VERSION,
  type WorkspaceData
} from '../shared/storage'
import type { SecretCipher } from './secrets'
import { redactHistoryEntry, redactRunReport } from './secrets'
import type { RuntimeEnvironment } from './http-engine'
import type { EnvironmentMutation } from './script-runner'
import { validateSaveWorkspaceInput, validateWorkspaceData } from './workspace-validation'
import type { RunReport } from '../shared/testing'

type StoredEnvironmentVariable = EnvironmentVariable & { encryptedValue?: string }
type StoredEnvironment = Omit<Environment, 'variables'> & { variables: StoredEnvironmentVariable[] }
type StoredWorkspaceData = Omit<WorkspaceData, 'environments'> & { environments: StoredEnvironment[] }

function toPublicWorkspace(stored: StoredWorkspaceData): WorkspaceData {
  return {
    settings: stored.settings,
    collections: stored.collections,
    sequences: stored.sequences,
    environments: stored.environments.map((environment) => ({
      id: environment.id,
      name: environment.name,
      variables: environment.variables.map((variable) => ({
        id: variable.id,
        key: variable.key,
        value: variable.secret ? '' : variable.value,
        enabled: variable.enabled,
        secret: variable.secret,
        ...(variable.secret ? { hasValue: Boolean(variable.encryptedValue) } : {})
      }))
    }))
  }
}

export class WorkspaceStore {
  private writeQueue: Promise<void> = Promise.resolve()
  private historyQueue: Promise<void> = Promise.resolve()
  private reportsQueue: Promise<void> = Promise.resolve()
  private readonly historyFilePath: string
  private readonly reportsFilePath: string

  constructor(
    private readonly filePath: string,
    private readonly cipher: SecretCipher
  ) {
    this.historyFilePath = join(dirname(filePath), 'history.json')
    this.reportsFilePath = join(dirname(filePath), 'run-reports.json')
  }

  async exportEncryptedSecrets(): Promise<Record<string, string>> {
    await this.writeQueue
    const current = await this.read()
    const secrets: Record<string, string> = {}
    for (const environment of current.environments) {
      for (const variable of environment.variables) {
        if (variable.encryptedValue) {
          secrets[variable.id] = variable.encryptedValue
        }
      }
    }
    return secrets
  }

  async load(): Promise<WorkspaceData> {
    await this.writeQueue
    return toPublicWorkspace(await this.read())
  }

  save(input: unknown): Promise<WorkspaceData> {
    const result = this.writeQueue.then(() => this.saveNow(input))
    this.writeQueue = result.then(() => undefined, () => undefined)
    return result
  }

  async getRuntimeEnvironment(): Promise<RuntimeEnvironment> {
    await this.writeQueue
    const workspace = await this.read()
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
        if (!variable.encryptedValue) continue
        const value = this.cipher.decrypt(variable.encryptedValue)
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
    const workspace = await this.read()
    let environment = workspace.environments.find(
      (entry) => entry.id === workspace.settings.activeEnvironmentId
    )

    let changed = false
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
      changed = true
    }

    for (const mutation of mutations) {
      if (mutation.action === 'unset') {
        const before = environment.variables.length
        environment.variables = environment.variables.filter((entry) => entry.key !== mutation.key)
        if (environment.variables.length !== before) changed = true
        continue
      }

      const rawValue = mutation.value ?? ''
      const existing = environment.variables.find((entry) => entry.key === mutation.key)
      if (existing) {
        const isSecret = mutation.secret !== undefined ? mutation.secret : existing.secret
        existing.enabled = true
        existing.secret = isSecret
        if (isSecret) {
          existing.value = ''
          existing.encryptedValue = rawValue ? this.cipher.encrypt(rawValue) : undefined
        } else {
          existing.value = rawValue
          delete existing.encryptedValue
        }
        changed = true
      } else {
        const isSecret = mutation.secret === true
        environment.variables.push(
          isSecret
            ? {
                id: randomUUID(),
                key: mutation.key,
                value: '',
                enabled: true,
                secret: true,
                encryptedValue: rawValue ? this.cipher.encrypt(rawValue) : undefined
              }
            : {
                id: randomUUID(),
                key: mutation.key,
                value: rawValue,
                enabled: true,
                secret: false
              }
        )
        changed = true
      }
    }

    if (changed) {
      await this.writeAtomic(this.filePath, workspace)
    }
    return { changed, environmentName: environment.name }
  }

  getHistory(): Promise<HistoryEntry[]> {
    const result = this.historyQueue.then(async () => {
      const workspace = await this.read()
      const entries = await this.readHistory()
      return entries.slice(0, workspace.settings.historyLimit)
    })
    this.historyQueue = result.then(() => undefined, () => undefined)
    return result
  }

  appendHistory(entry: HistoryEntry, limit: number, secrets: Iterable<string>): Promise<HistoryEntry[]> {
    const result = this.historyQueue.then(async () => {
      if (limit <= 0) {
        await this.writeAtomic(this.historyFilePath, { entries: [] })
        return []
      }
      const entries = [redactHistoryEntry(entry, secrets), ...(await this.readHistory())].slice(0, limit)
      await this.writeAtomic(this.historyFilePath, { entries })
      return entries
    })
    this.historyQueue = result.then(() => undefined, () => undefined)
    return result
  }

  clearHistory(): Promise<void> {
    const result = this.historyQueue.then(() => this.writeAtomic(this.historyFilePath, { entries: [] }))
    this.historyQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private pruneHistory(limit: number): Promise<void> {
    const result = this.historyQueue.then(async () => {
      const entries = await this.readHistory()
      const retained = entries.slice(0, limit)
      if (retained.length !== entries.length) {
        await this.writeAtomic(this.historyFilePath, { entries: retained })
      }
    })
    this.historyQueue = result.then(() => undefined, () => undefined)
    return result
  }

  getRunReports(): Promise<RunReport[]> {
    const result = this.reportsQueue.then(async () => {
      const [workspace, reports] = await Promise.all([this.read(), this.readRunReports()])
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
      await this.writeAtomic(this.reportsFilePath, { reports: retained })
      return retained
    })
    this.reportsQueue = result.then(() => undefined, () => undefined)
    return result
  }

  clearRunReports(): Promise<void> {
    const result = this.reportsQueue.then(() => this.writeAtomic(this.reportsFilePath, { reports: [] }))
    this.reportsQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private pruneRunReports(retention: number): Promise<void> {
    const result = this.reportsQueue.then(async () => {
      const reports = await this.readRunReports()
      const counts = new Map<string, number>()
      const retained = retention <= 0 ? [] : reports.filter((report) => {
        const count = counts.get(report.sequenceId) ?? 0
        if (count >= retention) return false
        counts.set(report.sequenceId, count + 1)
        return true
      })
      if (retained.length !== reports.length) {
        await this.writeAtomic(this.reportsFilePath, { reports: retained })
      }
    })
    this.reportsQueue = result.then(() => undefined, () => undefined)
    return result
  }

  private async read(): Promise<StoredWorkspaceData> {
    let source: string
    try {
      source = await readFile(this.filePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return createEmptyWorkspace() as StoredWorkspaceData
      }
      throw error
    }

    const parsed: unknown = JSON.parse(source)
    if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || !('data' in parsed)) {
      throw new Error('Invalid workspace: missing its storage envelope.')
    }
    if (parsed.version !== CURRENT_STORAGE_VERSION) {
      throw new Error(`Unsupported workspace storage version: ${String(parsed.version)}.`)
    }
    validateWorkspaceData(parsed.data)
    return parsed.data as StoredWorkspaceData
  }

  private async readHistory(): Promise<HistoryEntry[]> {
    let source: string
    try {
      source = await readFile(this.historyFilePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }

    const parsed: unknown = JSON.parse(source)
    if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || !('data' in parsed)) {
      throw new Error('Invalid request history: missing its storage envelope.')
    }
    if (parsed.version !== CURRENT_STORAGE_VERSION) {
      throw new Error(`Unsupported request history version: ${String(parsed.version)}.`)
    }
    if (typeof parsed.data !== 'object' || parsed.data === null || !('entries' in parsed.data) || !Array.isArray(parsed.data.entries)) {
      throw new Error('Invalid request history: entries must be an array.')
    }
    return parsed.data.entries as HistoryEntry[]
  }

  private async readRunReports(): Promise<RunReport[]> {
    let source: string
    try {
      source = await readFile(this.reportsFilePath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }

    const parsed: unknown = JSON.parse(source)
    if (typeof parsed !== 'object' || parsed === null || !('version' in parsed) || !('data' in parsed)) {
      throw new Error('Invalid run reports: missing its storage envelope.')
    }
    if (parsed.version !== CURRENT_STORAGE_VERSION) {
      throw new Error(`Unsupported run reports version: ${String(parsed.version)}.`)
    }
    if (typeof parsed.data !== 'object' || parsed.data === null || !('reports' in parsed.data) || !Array.isArray(parsed.data.reports)) {
      throw new Error('Invalid run reports: reports must be an array.')
    }
    return parsed.data.reports as RunReport[]
  }

  private async saveNow(input: unknown): Promise<WorkspaceData> {
    validateSaveWorkspaceInput(input)
    const current = await this.read()
    const existingSecrets = new Map<string, string>()
    current.environments.forEach((environment) => {
      environment.variables.forEach((variable) => {
        if (variable.encryptedValue) existingSecrets.set(variable.id, variable.encryptedValue)
      })
    })

    const environments: StoredEnvironment[] = input.environments.map((environment) => ({
      id: environment.id,
      name: environment.name,
      variables: environment.variables.map((variable) => {
        if (!variable.secret) {
          return {
            id: variable.id,
            key: variable.key,
            value: variable.value,
            enabled: variable.enabled,
            secret: false
          }
        }

        const hasChange = Object.hasOwn(input.secretChanges, variable.id)
        const change = input.secretChanges[variable.id]
        const encryptedValue = hasChange
          ? change
            ? this.cipher.encrypt(change)
            : undefined
          : existingSecrets.get(variable.id)

        return {
          id: variable.id,
          key: variable.key,
          value: '',
          enabled: variable.enabled,
          secret: true,
          encryptedValue
        }
      })
    }))

    const stored: StoredWorkspaceData = {
      settings: input.settings,
      collections: input.collections,
      environments,
      sequences: input.sequences
    }
    await this.writeAtomic(this.filePath, stored)
    if (current.settings.historyLimit !== input.settings.historyLimit) {
      await this.pruneHistory(input.settings.historyLimit)
    }
    if (current.settings.reportRetention !== input.settings.reportRetention) {
      await this.pruneRunReports(input.settings.reportRetention)
    }
    return toPublicWorkspace(stored)
  }

  private async writeAtomic<T>(filePath: string, data: T): Promise<void> {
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
