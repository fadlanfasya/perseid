import type {
  Collection,
  Environment,
  HistoryEntry,
  WorkspaceSettings
} from './domain'
import type { SequenceDefinition } from './testing'
import type { RunReport } from './testing'

export const CURRENT_STORAGE_VERSION = 1

export const DEFAULT_WORKSPACE_SETTINGS: WorkspaceSettings = {
  activeEnvironmentId: null,
  requestTimeoutMs: 30_000,
  historyLimit: 100,
  reportRetention: 50
}

export interface StorageEnvelope<T> {
  version: number
  data: T
}

export interface WorkspaceData {
  settings: WorkspaceSettings
  collections: Collection[]
  environments: Environment[]
  sequences: SequenceDefinition[]
}

export interface HistoryData {
  entries: HistoryEntry[]
}

export interface RunReportsData {
  reports: RunReport[]
}

export function createStorageEnvelope<T>(data: T): StorageEnvelope<T> {
  return { version: CURRENT_STORAGE_VERSION, data }
}

export function createEmptyWorkspace(): WorkspaceData {
  return {
    settings: { ...DEFAULT_WORKSPACE_SETTINGS },
    collections: [],
    environments: [],
    sequences: []
  }
}
