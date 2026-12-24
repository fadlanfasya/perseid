import { basename } from 'node:path'
import type { Collection, CollectionFolder, HistoryEntry, JsonValue, RequestDefinition, ResponseSummary } from '../shared/domain'
import { resolveEffectiveRequest } from '../shared/inheritance'
import type { SequencePromptRequest, SequencePromptResponse, SequenceStepProgressEvent } from '../shared/ipc'
import type {
  Assertion,
  AssertionResult,
  Extraction,
  ExtractionResult,
  RunIterationReport,
  RunReport,
  SequenceDefinition,
  SequenceStep,
  StepCondition,
  StepReport,
  StepVariableSnapshot,
  StepVariableSource
} from '../shared/testing'
import {
  applyBodyFieldOverrides,
  detectMimeType,
  readFileEncoded,
  type BodyFieldOverride
} from './file-encoding'
import { executeHttpRequest, type RuntimeEnvironment } from './http-engine'
import { redactRunReport, redactSecrets } from './secrets'

export interface SequenceRunnerOptions {
  runId: string
  sequence: SequenceDefinition
  collections: Collection[]
  runtime: RuntimeEnvironment
  dataRows?: Array<Record<string, string>>
  startStepIndex?: number
  endStepIndex?: number
  seedVariables?: Record<string, string>
  signal?: AbortSignal
  fetchRequest?: typeof fetch
  onRequestComplete?: (entry: HistoryEntry, secrets: string[]) => Promise<void>
  onPromptInput?: (prompt: SequencePromptRequest) => Promise<SequencePromptResponse | null>
  onStepProgress?: (progress: SequenceStepProgressEvent) => void
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function findRequestInContainer(
  container: Collection | CollectionFolder,
  requestId: string
): RequestDefinition | undefined {
  const request = container.requests.find((entry) => entry.id === requestId)
  if (request) return request
  for (const folder of container.folders) {
    const nested = findRequestInContainer(folder, requestId)
    if (nested) return nested
  }
  return undefined
}

export function findSequenceRequest(collections: Collection[], requestId: string): RequestDefinition | undefined {
  for (const collection of collections) {
    const request = findRequestInContainer(collection, requestId)
    if (request) return request
  }
  return undefined
}

function getPath(value: JsonValue, path: string): JsonValue | undefined {
  let current: unknown = value
  for (const part of path.split('.')) {
    if (Array.isArray(current) && /^\d+$/.test(part)) {
      current = current[Number(part)]
    } else if (typeof current === 'object' && current !== null && Object.hasOwn(current, part)) {
      current = (current as Record<string, unknown>)[part]
    } else {
      return undefined
    }
  }
  return current as JsonValue | undefined
}

function equalJson(left: JsonValue, right: JsonValue): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => equalJson(value, right[index]))
  }
  if (Array.isArray(left) || Array.isArray(right)) return false
  if (typeof left === 'object' && left !== null && typeof right === 'object' && right !== null) {
    const leftRecord = left as Record<string, JsonValue>
    const rightRecord = right as Record<string, JsonValue>
    const leftKeys = Object.keys(leftRecord).sort()
    const rightKeys = Object.keys(rightRecord).sort()
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
      key === rightKeys[index] && equalJson(leftRecord[key], rightRecord[key])
    )
  }
  return false
}

function containsJson(actual: JsonValue, expected: JsonValue): boolean {
  if (typeof actual === 'string' && typeof expected === 'string') return actual.includes(expected)
  if (Array.isArray(actual)) return actual.some((value) => equalJson(value, expected))
  if (typeof actual === 'object' && actual !== null && typeof expected === 'object' && expected !== null) {
    return Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && equalJson(actual[key], value))
  }
  return false
}

function testRegexPattern(text: string, pattern: string): { matched: boolean; error?: string } {
  try {
    const regex = new RegExp(pattern)
    return { matched: regex.test(text) }
  } catch (error) {
    return {
      matched: false,
      error: error instanceof Error ? `Invalid regex: ${error.message}` : 'Invalid regex pattern.'
    }
  }
}

function parsedBody(response: ResponseSummary): JsonValue | undefined {
  if (!response.bodyPreview) return undefined
  try {
    return JSON.parse(response.bodyPreview) as JsonValue
  } catch {
    return undefined
  }
}

function evaluateAssertion(assertion: Assertion, response: ResponseSummary, body: JsonValue | undefined): AssertionResult {
  let actual: JsonValue | undefined
  let passed = false
  let expected: JsonValue | undefined
  let customMessage: string | undefined

  if (assertion.source === 'status') {
    actual = response.status
    expected = assertion.expected
    passed = actual === expected
  } else if (assertion.source === 'responseTime') {
    actual = Math.round(response.durationMs)
    expected = assertion.expected
    passed = response.durationMs < assertion.expected
    if (!passed) {
      customMessage = `Response time (${actual} ms) exceeded limit of ${expected} ms.`
    }
  } else if (assertion.source === 'body') {
    actual = response.bodyPreview
    expected = assertion.expected
    if (assertion.operator === 'contains') {
      passed = response.bodyPreview.includes(assertion.expected)
    } else {
      const rx = testRegexPattern(response.bodyPreview, assertion.expected)
      passed = rx.matched
      if (rx.error) customMessage = rx.error
    }
  } else if (assertion.source === 'header') {
    const header = Object.entries(response.headers).find(([key]) => key.toLowerCase() === assertion.path.toLowerCase())?.[1]
    actual = header
    expected = assertion.expected
    if (typeof header === 'string') {
      if (assertion.operator === 'equals') {
        passed = header === assertion.expected
      } else if (assertion.operator === 'contains') {
        passed = header.includes(assertion.expected)
      } else {
        const rx = testRegexPattern(header, assertion.expected)
        passed = rx.matched
        if (rx.error) customMessage = rx.error
      }
    }
  } else {
    actual = body === undefined ? undefined : getPath(body, assertion.path)
    if (assertion.operator === 'exists') {
      passed = actual !== undefined
    } else if (assertion.operator === 'matches') {
      expected = assertion.expected
      if (actual !== undefined) {
        const textValue = typeof actual === 'string' ? actual : JSON.stringify(actual)
        const rx = testRegexPattern(textValue, assertion.expected)
        passed = rx.matched
        if (rx.error) customMessage = rx.error
      }
    } else {
      expected = assertion.expected
      passed = actual !== undefined && (assertion.operator === 'equals'
        ? equalJson(actual, assertion.expected)
        : containsJson(actual, assertion.expected))
    }
  }

  return {
    assertionId: assertion.id,
    passed,
    ...(actual === undefined ? {} : { actual }),
    ...(expected === undefined ? {} : { expected }),
    message: passed ? 'Assertion passed.' : (customMessage ?? `Assertion failed (${assertion.source}.${assertion.operator}).`)
  }
}

function toVariableValue(value: JsonValue): string {
  return typeof value === 'string' ? value : value === null ? '' : JSON.stringify(value)
}

function extractValue(extraction: Extraction, response: ResponseSummary, body: JsonValue | undefined): JsonValue | undefined {
  if (extraction.source === 'json') {
    return body === undefined ? undefined : getPath(body, extraction.path)
  }
  return Object.entries(response.headers).find(([key]) => key.toLowerCase() === extraction.path.toLowerCase())?.[1]
}

function evaluateStepCondition(
  condition: StepCondition,
  runVariables: ReadonlyMap<string, string>,
  runtimeVariables: ReadonlyMap<string, string>
): { passed: boolean; reason: string } {
  const varName = condition.variable.trim()
  if (!varName) return { passed: true, reason: '' }
  const actual = runVariables.has(varName) ? runVariables.get(varName) : runtimeVariables.get(varName)
  const expected = condition.expected ?? ''
  if (condition.operator === 'exists') {
    const passed = actual !== undefined && actual !== ''
    return { passed, reason: `Skipped because {{${varName}}} is empty or undefined.` }
  }
  if (condition.operator === 'notExists') {
    const passed = actual === undefined || actual === ''
    return { passed, reason: `Skipped because {{${varName}}} already has a value.` }
  }
  if (condition.operator === 'equals') {
    const passed = (actual ?? '') === expected
    return { passed, reason: `Skipped because {{${varName}}} did not equal "${expected}".` }
  }
  if (condition.operator === 'notEquals') {
    const passed = (actual ?? '') !== expected
    return { passed, reason: `Skipped because {{${varName}}} equaled "${expected}".` }
  }
  const passed = (actual ?? '').includes(expected)
  return { passed, reason: `Skipped because {{${varName}}} did not contain "${expected}".` }
}

function makeSkippedStep(
  step: SequenceStep,
  requestName: string,
  iterationIndex?: number,
  request?: RequestDefinition
): StepReport {
  return {
    stepId: step.id,
    requestId: step.requestId,
    requestName,
    ...(request ? { requestMethod: request.method, requestUrl: request.url } : {}),
    status: 'skipped',
    durationMs: 0,
    ...(iterationIndex !== undefined ? { iterationIndex } : {}),
    assertions: [],
    extractions: [],
    error: 'Skipped because an earlier step did not pass.'
  }
}

function buildStepVariableSnapshots(
  envVariables: ReadonlyMap<string, string>,
  runVariables: ReadonlyMap<string, string>,
  sources: ReadonlyMap<string, StepVariableSource>,
  secretKeys: ReadonlySet<string>
): StepVariableSnapshot[] {
  const merged = new Map<string, { value: string; source: StepVariableSource }>()
  for (const [key, value] of envVariables) {
    merged.set(key, { value, source: 'environment' })
  }
  for (const [key, value] of runVariables) {
    merged.set(key, { value, source: sources.get(key) ?? 'extracted' })
  }
  return [...merged.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => {
      if (secretKeys.has(key)) {
        return { key, source: entry.source, redacted: true }
      }
      const value = entry.value.length > 500 ? `${entry.value.slice(0, 500)}…` : entry.value
      return { key, value, source: entry.source, redacted: false }
    })
}

async function runSingleIteration(
  options: SequenceRunnerOptions,
  secrets: Set<string>,
  seedVariables: Record<string, string> | undefined,
  iterationIndex: number | undefined,
  totalIterations: number | undefined
): Promise<{ status: RunReport['status']; steps: StepReport[]; durationMs: number }> {
  const iterStarted = performance.now()
  const runVariables = new Map<string, string>()
  const variableSources = new Map<string, StepVariableSource>()
  const secretKeys = new Set<string>(options.runtime.secretKeys ?? [])
  if (options.seedVariables) {
    for (const [key, value] of Object.entries(options.seedVariables)) {
      runVariables.set(key, value)
      variableSources.set(key, 'seed')
    }
  }
  if (seedVariables) {
    for (const [key, value] of Object.entries(seedVariables)) {
      runVariables.set(key, value)
      variableSources.set(key, 'data')
    }
  }

  const steps: StepReport[] = []
  let status: RunReport['status'] = 'passed'
  let stopped = false

  const emitProgress = (
    stepId: string,
    stepIndex: number,
    phase: SequenceStepProgressEvent['phase'],
    extra?: {
      durationMs?: number
      httpStatus?: number
      error?: string
      attempt?: number
      maxAttempts?: number
      delayMs?: number
    }
  ) => {
    options.onStepProgress?.({
      runId: options.runId,
      sequenceId: options.sequence.id,
      stepId,
      stepIndex,
      totalSteps: options.sequence.steps.length,
      phase,
      ...(iterationIndex !== undefined ? { iterationIndex } : {}),
      ...(totalIterations !== undefined ? { totalIterations } : {}),
      ...(extra?.attempt !== undefined ? { attempt: extra.attempt } : {}),
      ...(extra?.maxAttempts !== undefined ? { maxAttempts: extra.maxAttempts } : {}),
      ...(extra?.delayMs !== undefined ? { delayMs: extra.delayMs } : {}),
      ...(extra?.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
      ...(extra?.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
      ...(extra?.error ? { error: redactSecrets(extra.error, [...secrets]) } : {})
    })
  }

  for (let stepIndex = 0; stepIndex < options.sequence.steps.length; stepIndex += 1) {
    const step = options.sequence.steps[stepIndex]
    const request = findSequenceRequest(options.collections, step.requestId)
    const outsideRange =
      (options.startStepIndex !== undefined && stepIndex < options.startStepIndex) ||
      (options.endStepIndex !== undefined && stepIndex > options.endStepIndex)
    if (outsideRange) {
      const reason = 'Skipped (outside selected run range).'
      steps.push({
        stepId: step.id,
        requestId: step.requestId,
        requestName: request?.name ?? 'Missing request',
        ...(request ? { requestMethod: request.method, requestUrl: request.url } : {}),
        status: 'skipped',
        durationMs: 0,
        ...(iterationIndex !== undefined ? { iterationIndex } : {}),
        assertions: [],
        extractions: [],
        error: reason
      })
      emitProgress(step.id, stepIndex, 'skipped', { durationMs: 0, error: reason })
      continue
    }

    if (step.disabled) {
      const reason = 'Skipped because this step is disabled.'
      steps.push({
        stepId: step.id,
        requestId: step.requestId,
        requestName: request?.name ?? 'Missing request',
        ...(request ? { requestMethod: request.method, requestUrl: request.url } : {}),
        status: 'skipped',
        durationMs: 0,
        ...(iterationIndex !== undefined ? { iterationIndex } : {}),
        assertions: [],
        extractions: [],
        error: reason
      })
      emitProgress(step.id, stepIndex, 'skipped', { durationMs: 0, error: reason })
      continue
    }

    if (stopped) {
      const skipped = makeSkippedStep(step, request?.name ?? 'Missing request', iterationIndex, request)
      steps.push(skipped)
      emitProgress(step.id, stepIndex, 'skipped', { durationMs: 0, error: skipped.error })
      continue
    }

    if (!request) {
      status = 'failed'
      if (!step.continueOnFailure) stopped = true
      const missingError = 'The saved request for this step could not be found.'
      steps.push({
        stepId: step.id,
        requestId: step.requestId,
        requestName: 'Missing request',
        status: 'failed',
        durationMs: 0,
        ...(iterationIndex !== undefined ? { iterationIndex } : {}),
        assertions: [],
        extractions: [],
        error: missingError
      })
      emitProgress(step.id, stepIndex, 'failed', { durationMs: 0, error: missingError })
      continue
    }

    if (step.runIf && step.runIf.variable.trim()) {
      const cond = evaluateStepCondition(step.runIf, runVariables, options.runtime.variables)
      if (!cond.passed) {
        steps.push({
          stepId: step.id,
          requestId: request.id,
          requestName: request.name,
          requestMethod: request.method,
          requestUrl: request.url,
          status: 'skipped',
          durationMs: 0,
          ...(iterationIndex !== undefined ? { iterationIndex } : {}),
          assertions: [],
          extractions: [],
          error: cond.reason
        })
        emitProgress(step.id, stepIndex, 'skipped', { durationMs: 0, error: cond.reason })
        continue
      }
    }

    const delayMs = Math.max(0, Math.min(300000, step.delayMs ?? 0))
    if (delayMs > 0) {
      emitProgress(step.id, stepIndex, 'waiting', { delayMs })
      const completedWait = await sleepWithSignal(delayMs, options.signal)
      if (!completedWait) {
        status = 'cancelled'
        stopped = true
        const cancelError = 'Cancelled during step delay.'
        steps.push({
          stepId: step.id,
          requestId: request.id,
          requestName: request.name,
          requestMethod: request.method,
          requestUrl: request.url,
          status: 'cancelled',
          durationMs: 0,
          delayedMs: delayMs,
          ...(iterationIndex !== undefined ? { iterationIndex } : {}),
          assertions: [],
          extractions: [],
          error: cancelError
        })
        emitProgress(step.id, stepIndex, 'cancelled', { durationMs: 0, error: cancelError })
        continue
      }
    }

    const stepPrompts = step.prompts ?? []
    const bodyOverrides: BodyFieldOverride[] = []
    const historyBodyOverrides: BodyFieldOverride[] = []
    const promptedVariables = new Set<string>()
    const promptedBodyFields = new Set<string>()
    if (stepPrompts.length > 0) {
      if (!options.onPromptInput) {
        status = 'failed'
        if (!step.continueOnFailure) stopped = true
        const noPromptError = 'This step requires manual input, but no prompt handler is available.'
        steps.push({
          stepId: step.id,
          requestId: request.id,
          requestName: request.name,
          requestMethod: request.method,
          requestUrl: request.url,
          status: 'failed',
          durationMs: 0,
          ...(iterationIndex !== undefined ? { iterationIndex } : {}),
          assertions: [],
          extractions: [],
          error: noPromptError
        })
        emitProgress(step.id, stepIndex, 'failed', { durationMs: 0, error: noPromptError })
        continue
      }

      emitProgress(step.id, stepIndex, 'prompting')
      const promptResponse = await options.onPromptInput({
        runId: options.runId,
        stepId: step.id,
        stepIndex,
        totalSteps: options.sequence.steps.length,
        requestName: request.name,
        method: request.method,
        url: request.url,
        prompts: stepPrompts
      })

      if (options.signal?.aborted || !promptResponse || promptResponse.cancelled) {
        status = 'cancelled'
        stopped = true
        const cancelError = 'Cancelled while waiting for manual input.'
        steps.push({
          stepId: step.id,
          requestId: request.id,
          requestName: request.name,
          requestMethod: request.method,
          requestUrl: request.url,
          status: 'cancelled',
          durationMs: 0,
          ...(iterationIndex !== undefined ? { iterationIndex } : {}),
          assertions: [],
          extractions: [],
          error: cancelError
        })
        emitProgress(step.id, stepIndex, 'cancelled', { durationMs: 0, error: cancelError })
        continue
      }

      let promptError: string | null = null
      for (const prompt of stepPrompts) {
        const rawValue = promptResponse.values[prompt.id] ?? ''
        const variableName = prompt.variable.trim()
        const bodyField = prompt.bodyField?.trim()
        if (variableName) promptedVariables.add(variableName)
        if (bodyField) promptedBodyFields.add(bodyField)

        if (prompt.inputType === 'file') {
          const filePath = rawValue.trim()
          if (!filePath) {
            promptError = `No file selected for "${prompt.label}".`
            break
          }
          const effectiveMode = promptResponse.fileModes?.[prompt.id] ?? prompt.fileMode ?? 'base64'
          if (effectiveMode === 'file') {
            const fileName = basename(filePath)
            const mimeType = detectMimeType(filePath)
            if (variableName) {
              runVariables.set(variableName, filePath)
              runVariables.set(`${variableName}_name`, fileName)
              runVariables.set(`${variableName}_mime`, mimeType)
              variableSources.set(variableName, 'prompt')
              variableSources.set(`${variableName}_name`, 'prompt')
              variableSources.set(`${variableName}_mime`, 'prompt')
            }
            if (bodyField) {
              bodyOverrides.push({ field: bodyField, value: filePath, kind: 'file' })
              historyBodyOverrides.push({ field: bodyField, value: filePath, kind: 'file' })
            }
          } else {
            try {
              const encoded = await readFileEncoded(filePath, effectiveMode)
              if (variableName) {
                runVariables.set(variableName, encoded.value)
                runVariables.set(`${variableName}_name`, encoded.fileName)
                runVariables.set(`${variableName}_mime`, encoded.mimeType)
                variableSources.set(variableName, 'prompt')
                variableSources.set(`${variableName}_name`, 'prompt')
                variableSources.set(`${variableName}_mime`, 'prompt')
                if (prompt.secret) secretKeys.add(variableName)
              }
              if (prompt.secret && encoded.value) {
                secrets.add(encoded.value)
              }
              if (bodyField) {
                bodyOverrides.push({ field: bodyField, value: encoded.value, kind: 'text' })
                const historyValue = encoded.value.length > 16384
                  ? `[${effectiveMode}: ${encoded.fileName} (${encoded.sizeBytes} B)]`
                  : encoded.value
                historyBodyOverrides.push({ field: bodyField, value: historyValue, kind: 'text' })
              }
            } catch (error) {
              promptError = error instanceof Error
                ? `Failed to read file for "${prompt.label}": ${error.message}`
                : `Failed to read file for "${prompt.label}".`
              break
            }
          }
        } else {
          if (variableName) {
            runVariables.set(variableName, rawValue)
            variableSources.set(variableName, 'prompt')
            if (prompt.secret) secretKeys.add(variableName)
          }
          if (prompt.secret && rawValue) {
            secrets.add(rawValue)
          }
          if (bodyField) {
            bodyOverrides.push({ field: bodyField, value: rawValue, kind: 'text' })
            historyBodyOverrides.push({ field: bodyField, value: rawValue, kind: 'text' })
          }
        }
      }

      if (promptError) {
        status = 'failed'
        if (!step.continueOnFailure) stopped = true
        steps.push({
          stepId: step.id,
          requestId: request.id,
          requestName: request.name,
          requestMethod: request.method,
          requestUrl: request.url,
          status: 'failed',
          durationMs: 0,
          ...(iterationIndex !== undefined ? { iterationIndex } : {}),
          assertions: [],
          extractions: [],
          error: promptError
        })
        emitProgress(step.id, stepIndex, 'failed', { durationMs: 0, error: promptError })
        continue
      }
    }

    const isPolling = Boolean(step.poll?.enabled)
    const maxAttempts = isPolling
      ? Math.max(2, Math.min(100, step.poll!.maxAttempts))
      : 1 + Math.max(0, Math.min(10, step.retryCount ?? 0))
    const retryDelayMs = isPolling
      ? Math.max(100, Math.min(60000, step.poll!.intervalMs))
      : Math.max(0, Math.min(60000, step.retryDelayMs ?? 500))
    const pollTimeoutMs = isPolling && step.poll?.timeoutMs
      ? Math.max(500, Math.min(600000, step.poll.timeoutMs))
      : undefined
    const pollDeadline = pollTimeoutMs !== undefined ? Date.now() + pollTimeoutMs : undefined
    const inheritedRaw = resolveEffectiveRequest(request, options.collections).effectiveRequest
    const inherited: RequestDefinition =
      inheritedRaw.files && (promptedVariables.size > 0 || promptedBodyFields.size > 0)
        ? {
            ...inheritedRaw,
            files: inheritedRaw.files.filter(
              (entry) =>
                !promptedVariables.has(entry.variable.trim()) &&
                !(entry.bodyField?.trim() && promptedBodyFields.has(entry.bodyField.trim()))
            )
          }
        : inheritedRaw
    const effectiveRequest = applyBodyFieldOverrides(inherited, bodyOverrides)
    const historyRequest = applyBodyFieldOverrides(inherited, historyBodyOverrides)

    let attempts = 0
    let stepStartedAt = new Date().toISOString()
    let lastResult: Awaited<ReturnType<typeof executeHttpRequest>> | undefined
    let lastAssertions: AssertionResult[] = []
    let lastExtractions: ExtractionResult[] = []
    let lastFailed = false
    let cancelledDuringRetry = false
    let pollTimedOut = false

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt
      emitProgress(
        step.id,
        stepIndex,
        attempt === 1 ? 'running' : isPolling ? 'polling' : 'retrying',
        { attempt, maxAttempts, ...(isPolling ? { delayMs: retryDelayMs } : {}) }
      )
      stepStartedAt = new Date().toISOString()

      const runtimeVariables = new Map(options.runtime.variables)
      for (const [key, value] of runVariables) runtimeVariables.set(key, value)
      const runtime: RuntimeEnvironment = { ...options.runtime, variables: runtimeVariables }
      const result = await executeHttpRequest(effectiveRequest, runtime, options.signal, options.fetchRequest)
      for (const value of result.redactionValues) secrets.add(value)
      lastResult = result

      const body = parsedBody(result.response)
      const extractionResults: ExtractionResult[] = []
      const pendingRunVars = new Map<string, { value: string; secret: boolean }>()
      let extractionFailed = false
      for (const extraction of step.extractions) {
        const value = extractValue(extraction, result.response, body)
        if (value === undefined || !extraction.variable.trim()) {
          extractionFailed = true
          extractionResults.push({
            extractionId: extraction.id,
            variable: extraction.variable,
            success: false,
            redacted: Boolean(extraction.secret),
            message: 'The response value could not be extracted.'
          })
          continue
        }

        const variableValue = toVariableValue(value)
        pendingRunVars.set(extraction.variable, { value: variableValue, secret: Boolean(extraction.secret) })
        if (extraction.secret && variableValue) secrets.add(variableValue)
        extractionResults.push({
          extractionId: extraction.id,
          variable: extraction.variable,
          success: true,
          redacted: Boolean(extraction.secret),
          ...(extraction.secret ? {} : { value })
        })
      }

      const assertions = step.assertions.map((assertion) => evaluateAssertion(assertion, result.response, body))
      const assertionFailed = assertions.some((assertion) => !assertion.passed)
      const failed = Boolean(result.response.error) || extractionFailed || assertionFailed

      lastAssertions = assertions
      lastExtractions = extractionResults
      lastFailed = failed

      // Commit extracted variables on success or on final attempt
      if (!failed || attempt === maxAttempts) {
        for (const [key, entry] of pendingRunVars) {
          runVariables.set(key, entry.value)
          variableSources.set(key, 'extracted')
          if (entry.secret) secretKeys.add(key)
        }
      }

      if (result.cancelled || !failed) {
        break
      }

      if (attempt < maxAttempts) {
        if (pollDeadline !== undefined && Date.now() >= pollDeadline) {
          pollTimedOut = true
          for (const [key, entry] of pendingRunVars) {
            runVariables.set(key, entry.value)
            variableSources.set(key, 'extracted')
            if (entry.secret) secretKeys.add(key)
          }
          break
        }
        const waitMs = pollDeadline !== undefined
          ? Math.min(retryDelayMs, Math.max(0, pollDeadline - Date.now()))
          : retryDelayMs
        if (waitMs > 0) {
          const okWait = await sleepWithSignal(waitMs, options.signal)
          if (!okWait) {
            cancelledDuringRetry = true
            break
          }
        }
      }
    }

    const finalResult = lastResult!
    let historyError: string | undefined
    try {
      const historyId = iterationIndex !== undefined
        ? `${options.runId}:iter${iterationIndex}:${step.id}`
        : `${options.runId}:${step.id}`
      await options.onRequestComplete?.({
        id: historyId,
        request: historyRequest,
        response: finalResult.response,
        startedAt: stepStartedAt
      }, [...secrets])
    } catch (error) {
      historyError = error instanceof Error ? error.message : 'Unable to persist step history.'
    }

    const wasCancelled = finalResult.cancelled || cancelledDuringRetry
    const stepStatus: StepReport['status'] = wasCancelled ? 'cancelled' : lastFailed ? 'failed' : 'passed'
    const stepError = cancelledDuringRetry
      ? (isPolling ? 'Cancelled during polling interval.' : 'Cancelled during retry backoff.')
      : pollTimedOut
        ? `Polling timed out after ${attempts} attempts (${pollTimeoutMs} ms).`
        : finalResult.response.error
    const variableSnapshots = buildStepVariableSnapshots(
      options.runtime.variables,
      runVariables,
      variableSources,
      secretKeys
    )
    steps.push({
      stepId: step.id,
      requestId: request.id,
      requestName: request.name,
      requestMethod: effectiveRequest.method,
      requestUrl: finalResult.resolvedUrl ?? effectiveRequest.url,
      status: stepStatus,
      startedAt: stepStartedAt,
      durationMs: finalResult.response.durationMs,
      ...(attempts > 1 ? { attempts } : {}),
      ...(delayMs > 0 ? { delayedMs: delayMs } : {}),
      ...(iterationIndex !== undefined ? { iterationIndex } : {}),
      response: finalResult.response,
      assertions: lastAssertions,
      extractions: lastExtractions,
      ...(variableSnapshots.length > 0 ? { variables: variableSnapshots } : {}),
      ...(stepError ? { error: stepError } : {}),
      ...(historyError ? { historyError } : {})
    })
    emitProgress(step.id, stepIndex, stepStatus, {
      attempt: attempts,
      maxAttempts,
      durationMs: finalResult.response.durationMs,
      httpStatus: finalResult.response.status,
      error: stepError
    })

    if (wasCancelled) {
      status = 'cancelled'
      stopped = true
    } else if (lastFailed) {
      status = 'failed'
      if (!step.continueOnFailure) {
        stopped = true
      }
    }
  }

  return {
    status,
    steps,
    durationMs: Math.round((performance.now() - iterStarted) * 100) / 100
  }
}

export async function executeSequence(options: SequenceRunnerOptions): Promise<RunReport> {
  const started = performance.now()
  const startedAt = new Date().toISOString()
  const secrets = new Set(options.runtime.secretValues)
  let status: RunReport['status'] = 'passed'
  let runError: string | undefined
  let steps: StepReport[] = []
  let iterations: RunIterationReport[] | undefined

  if (options.sequence.steps.length === 0) {
    status = 'failed'
    runError = 'Add at least one request step before running this sequence.'
  } else if (options.dataRows && options.dataRows.length > 0) {
    iterations = []
    const totalIterations = options.dataRows.length
    for (let i = 0; i < totalIterations; i += 1) {
      if (options.signal?.aborted) {
        status = 'cancelled'
        break
      }
      const row = options.dataRows[i]
      const iterResult = await runSingleIteration(options, secrets, row, i, totalIterations)
      iterations.push({
        index: i,
        data: row,
        status: iterResult.status,
        durationMs: iterResult.durationMs,
        steps: iterResult.steps
      })
      steps.push(...iterResult.steps)
      if (iterResult.status === 'cancelled') {
        status = 'cancelled'
        break
      }
      if (iterResult.status === 'failed') {
        status = 'failed'
      }
    }
  } else {
    const single = await runSingleIteration(options, secrets, undefined, undefined, undefined)
    status = single.status
    steps = single.steps
  }

  const report: RunReport = {
    id: options.runId,
    sequenceId: options.sequence.id,
    sequenceName: options.sequence.name,
    status,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round((performance.now() - started) * 100) / 100,
    steps,
    ...(iterations ? { iterations } : {}),
    ...(runError ? { error: runError } : {})
  }
  return redactRunReport(report, [...secrets])
}
