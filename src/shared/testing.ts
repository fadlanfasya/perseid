import type { FileEncodingMode, HttpMethod, JsonValue, ResponseSummary } from './domain'

export type Extraction = {
  id: string
  variable: string
  path: string
  source: 'header' | 'json'
  secret?: boolean
}

export type StepPromptInputType = 'text' | 'file'

export interface StepInputPrompt {
  id: string
  inputType?: StepPromptInputType
  variable: string
  label: string
  placeholder?: string
  bodyField?: string
  secret?: boolean
  fileMode?: FileEncodingMode
  accept?: string
}

export type Assertion =
  | { id: string; source: 'status'; operator: 'equals'; expected: number }
  | { id: string; source: 'responseTime'; operator: 'lessThan'; expected: number }
  | {
      id: string
      source: 'header'
      path: string
      operator: 'equals' | 'contains' | 'matches'
      expected: string
    }
  | {
      id: string
      source: 'body'
      operator: 'contains' | 'matches'
      expected: string
    }
  | { id: string; source: 'json'; path: string; operator: 'exists' }
  | {
      id: string
      source: 'json'
      path: string
      operator: 'equals' | 'contains'
      expected: JsonValue
    }
  | {
      id: string
      source: 'json'
      path: string
      operator: 'matches'
      expected: string
    }

export interface StepPollConfig {
  enabled: boolean
  intervalMs: number
  maxAttempts: number
  timeoutMs?: number
}

export type StepConditionOperator = 'equals' | 'notEquals' | 'contains' | 'exists' | 'notExists'

export interface StepCondition {
  variable: string
  operator: StepConditionOperator
  expected?: string
}

export interface SequenceStep {
  id: string
  requestId: string
  disabled?: boolean
  delayMs?: number
  retryCount?: number
  retryDelayMs?: number
  continueOnFailure?: boolean
  poll?: StepPollConfig
  runIf?: StepCondition
  prompts?: StepInputPrompt[]
  extractions: Extraction[]
  assertions: Assertion[]
}

export interface SequenceDefinition {
  id: string
  name: string
  description?: string
  steps: SequenceStep[]
}

export interface AssertionResult {
  assertionId: string
  passed: boolean
  actual?: JsonValue
  expected?: JsonValue
  message?: string
}

export interface ExtractionResult {
  extractionId: string
  variable: string
  success: boolean
  value?: JsonValue
  redacted: boolean
  message?: string
}

export type StepVariableSource = 'environment' | 'extracted' | 'prompt' | 'data' | 'seed'

export interface StepVariableSnapshot {
  key: string
  value?: string
  source: StepVariableSource
  redacted: boolean
}

export interface StepReport {
  stepId: string
  requestId: string
  requestName: string
  requestMethod?: HttpMethod
  requestUrl?: string
  status: 'passed' | 'failed' | 'skipped' | 'cancelled'
  startedAt?: string
  durationMs: number
  attempts?: number
  delayedMs?: number
  iterationIndex?: number
  response?: ResponseSummary
  assertions: AssertionResult[]
  extractions: ExtractionResult[]
  variables?: StepVariableSnapshot[]
  error?: string
  historyError?: string
}

export interface RunIterationReport {
  index: number
  data: Record<string, string>
  status: 'passed' | 'failed' | 'cancelled'
  durationMs: number
  steps: StepReport[]
}

export interface RunReport {
  id: string
  sequenceId: string
  sequenceName: string
  status: 'passed' | 'failed' | 'cancelled'
  startedAt: string
  finishedAt: string
  durationMs: number
  steps: StepReport[]
  iterations?: RunIterationReport[]
  error?: string
  persistenceError?: string
}
