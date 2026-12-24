import { HTTP_METHODS, type HttpMethod } from '../shared/domain'
import type { ExecuteRequestInput, ExecuteSequenceInput, SaveWorkspaceInput, SequencePromptResponse } from '../shared/ipc'
import type { RequestDefinition } from '../shared/domain'
import type { WorkspaceData } from '../shared/storage'
import type { Assertion, Extraction, SequenceDefinition, SequenceStep, StepInputPrompt } from '../shared/testing'

type UnknownRecord = Record<string, unknown>

function assertRecord(value: unknown, path: string): asserts value is UnknownRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Invalid workspace: ${path} must be an object.`)
  }
}

function assertArray(value: unknown, path: string): asserts value is unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid workspace: ${path} must be an array.`)
  }
}

function assertString(value: unknown, path: string): asserts value is string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid workspace: ${path} must be a string.`)
  }
}

function assertBoolean(value: unknown, path: string): asserts value is boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid workspace: ${path} must be a boolean.`)
  }
}

function assertInteger(value: unknown, path: string, minimum: number, maximum: number): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Invalid workspace: ${path} must be an integer from ${minimum} to ${maximum}.`)
  }
}

function validateKeyValue(value: unknown, path: string): void {
  assertRecord(value, path)
  assertString(value.id, `${path}.id`)
  assertString(value.key, `${path}.key`)
  assertString(value.value, `${path}.value`)
  assertBoolean(value.enabled, `${path}.enabled`)
}

function validateRequestBody(value: unknown, path: string): void {
  assertRecord(value, path)
  assertString(value.type, `${path}.type`)

  if (value.type === 'none') return
  if (value.type === 'raw') {
    if (value.format === undefined) value.format = 'json'
    if (!['json', 'text', 'xml'].includes(value.format as string)) {
      throw new Error(`Invalid workspace: ${path}.format is unsupported.`)
    }
    if (value.content === undefined) value.content = ''
    assertString(value.content, `${path}.content`)
    return
  }
  if (value.type === 'graphql') {
    if (value.query === undefined) value.query = ''
    if (value.variables === undefined) value.variables = ''
    assertString(value.query, `${path}.query`)
    assertString(value.variables, `${path}.variables`)
    return
  }
  if (value.type === 'urlencoded') {
    if (value.fields === undefined) value.fields = []
    assertArray(value.fields, `${path}.fields`)
    value.fields.forEach((field, index) => validateKeyValue(field, `${path}.fields[${index}]`))
    return
  }
  if (value.type === 'multipart') {
    if (value.fields === undefined) value.fields = []
    assertArray(value.fields, `${path}.fields`)
    value.fields.forEach((field, index) => {
      const fieldPath = `${path}.fields[${index}]`
      assertRecord(field, fieldPath)
      assertString(field.id, `${fieldPath}.id`)
      assertString(field.key, `${fieldPath}.key`)
      assertBoolean(field.enabled, `${fieldPath}.enabled`)
      if (field.type === 'text') {
        if (field.value === undefined) field.value = ''
        assertString(field.value, `${fieldPath}.value`)
      } else if (field.type === 'file') {
        if (field.filePath === undefined) field.filePath = ''
        assertString(field.filePath, `${fieldPath}.filePath`)
        if (field.encoding !== undefined && !['file', 'base64', 'dataUrl'].includes(field.encoding as string)) {
          throw new Error(`Invalid workspace: ${fieldPath}.encoding is unsupported.`)
        }
      } else {
        throw new Error(`Invalid workspace: ${fieldPath}.type is unsupported.`)
      }
    })
    return
  }
  throw new Error(`Invalid workspace: ${path}.type is unsupported.`)
}

function validateAuth(value: unknown, path: string): void {
  assertRecord(value, path)
  assertString(value.type, `${path}.type`)
  if (value.type === 'none' || value.type === 'inherit') return
  if (value.type === 'basic') {
    if (value.username === undefined) value.username = ''
    if (value.passwordSecretId === undefined) value.passwordSecretId = ''
    assertString(value.username, `${path}.username`)
    assertString(value.passwordSecretId, `${path}.passwordSecretId`)
    return
  }
  if (value.type === 'bearer') {
    if (value.tokenSecretId === undefined) value.tokenSecretId = ''
    assertString(value.tokenSecretId, `${path}.tokenSecretId`)
    return
  }
  if (value.type === 'apiKey') {
    if (value.key === undefined) value.key = ''
    if (value.valueSecretId === undefined) value.valueSecretId = ''
    if (value.placement === undefined) value.placement = 'header'
    assertString(value.key, `${path}.key`)
    assertString(value.valueSecretId, `${path}.valueSecretId`)
    if (!['header', 'query'].includes(value.placement as string)) {
      throw new Error(`Invalid workspace: ${path}.placement is unsupported.`)
    }
    return
  }
  if (value.type === 'oauth2') {
    if (!['client_credentials', 'authorization_code_pkce'].includes(value.grantType as string)) {
      throw new Error(`Invalid workspace: ${path}.grantType is unsupported.`)
    }
    if (value.tokenUrl === undefined) value.tokenUrl = ''
    if (value.clientId === undefined) value.clientId = ''
    assertString(value.tokenUrl, `${path}.tokenUrl`)
    assertString(value.clientId, `${path}.clientId`)
    if (value.authUrl !== undefined) assertString(value.authUrl, `${path}.authUrl`)
    if (value.redirectUri !== undefined) assertString(value.redirectUri, `${path}.redirectUri`)
    if (value.clientSecretId !== undefined) assertString(value.clientSecretId, `${path}.clientSecretId`)
    if (value.scope !== undefined) assertString(value.scope, `${path}.scope`)
    if (value.audience !== undefined) assertString(value.audience, `${path}.audience`)
    if (value.headerPrefix !== undefined) assertString(value.headerPrefix, `${path}.headerPrefix`)
    if (value.clientAuth !== undefined && !['body', 'header'].includes(value.clientAuth as string)) {
      throw new Error(`Invalid workspace: ${path}.clientAuth is unsupported.`)
    }
    if (value.tokenSecretId !== undefined) assertString(value.tokenSecretId, `${path}.tokenSecretId`)
    return
  }
  throw new Error(`Invalid workspace: ${path}.type is unsupported.`)
}

function validateResponseExamples(value: unknown, path: string): void {
  assertArray(value, path)
  value.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`
    assertRecord(entry, entryPath)
    assertString(entry.id, `${entryPath}.id`)
    assertString(entry.name, `${entryPath}.name`)
    assertInteger(entry.status, `${entryPath}.status`, 100, 599)
    assertRecord(entry.headers, `${entryPath}.headers`)
    for (const [k, v] of Object.entries(entry.headers)) {
      assertString(v, `${entryPath}.headers.${k}`)
    }
    assertString(entry.body, `${entryPath}.body`)
    assertString(entry.createdAt, `${entryPath}.createdAt`)
  })
}

function validateScripts(value: unknown, path: string): void {
  assertRecord(value, path)
  if (value.preRequest !== undefined) assertString(value.preRequest, `${path}.preRequest`)
  if (value.postResponse !== undefined) assertString(value.postResponse, `${path}.postResponse`)
}

function validateFileBindings(value: unknown, path: string): void {
  assertArray(value, path)
  value.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`
    assertRecord(entry, entryPath)
    assertString(entry.id, `${entryPath}.id`)
    assertBoolean(entry.enabled, `${entryPath}.enabled`)
    assertString(entry.filePath, `${entryPath}.filePath`)
    if (!['base64', 'dataUrl'].includes(entry.encoding as string)) {
      throw new Error(`Invalid workspace: ${entryPath}.encoding is unsupported.`)
    }
    assertString(entry.variable, `${entryPath}.variable`)
    if (entry.bodyField !== undefined) assertString(entry.bodyField, `${entryPath}.bodyField`)
  })
}

function validateRequest(value: unknown, path: string): void {
  assertRecord(value, path)
  assertString(value.id, `${path}.id`)
  assertString(value.name, `${path}.name`)
  if (value.description !== undefined) assertString(value.description, `${path}.description`)
  if (!HTTP_METHODS.includes(value.method as HttpMethod)) {
    throw new Error(`Invalid workspace: ${path}.method is unsupported.`)
  }
  assertString(value.url, `${path}.url`)
  if (value.query === undefined) value.query = []
  assertArray(value.query, `${path}.query`)
  value.query.forEach((entry, index) => validateKeyValue(entry, `${path}.query[${index}]`))
  if (value.headers === undefined) value.headers = []
  assertArray(value.headers, `${path}.headers`)
  value.headers.forEach((entry, index) => validateKeyValue(entry, `${path}.headers[${index}]`))
  validateAuth(value.auth, `${path}.auth`)
  validateRequestBody(value.body, `${path}.body`)
  if (value.files !== undefined) validateFileBindings(value.files, `${path}.files`)
  if (value.scripts !== undefined) validateScripts(value.scripts, `${path}.scripts`)
  if (value.examples !== undefined) validateResponseExamples(value.examples, `${path}.examples`)
  assertInteger(value.timeoutMs, `${path}.timeoutMs`, 1_000, 300_000)
}

export function validateRequestDefinition(value: unknown): asserts value is RequestDefinition {
  validateRequest(value, 'request')
}

export function validateExecuteRequestInput(value: unknown): asserts value is ExecuteRequestInput {
  assertRecord(value, 'execution')
  assertString(value.runId, 'execution.runId')
  if (value.runId.length === 0 || value.runId.length > 128) {
    throw new Error('Invalid workspace: execution.runId must contain 1 to 128 characters.')
  }
  validateRequestDefinition(value.request)
}

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every((entry) => isJsonValue(entry, depth + 1))
  if (typeof value === 'object') {
    return Object.values(value).every((entry) => isJsonValue(entry, depth + 1))
  }
  return false
}

function validateExtraction(value: unknown, path: string): asserts value is Extraction {
  assertRecord(value, path)
  assertString(value.id, `${path}.id`)
  assertString(value.variable, `${path}.variable`)
  assertString(value.path, `${path}.path`)
  if (!value.variable.trim() || !value.path.trim()) {
    throw new Error(`Invalid workspace: ${path} needs a variable name and a source path.`)
  }
  if (value.source !== 'header' && value.source !== 'json') {
    throw new Error(`Invalid workspace: ${path}.source is unsupported.`)
  }
  if (value.secret !== undefined) assertBoolean(value.secret, `${path}.secret`)
}

function validateAssertion(value: unknown, path: string): asserts value is Assertion {
  assertRecord(value, path)
  assertString(value.id, `${path}.id`)
  assertString(value.source, `${path}.source`)
  assertString(value.operator, `${path}.operator`)

  if (value.source === 'status') {
    if (value.operator !== 'equals') throw new Error(`Invalid workspace: ${path}.operator is unsupported.`)
    assertInteger(value.expected, `${path}.expected`, 100, 599)
    return
  }

  if (value.source === 'responseTime') {
    if (value.operator !== 'lessThan') throw new Error(`Invalid workspace: ${path}.operator is unsupported.`)
    assertInteger(value.expected, `${path}.expected`, 1, 300000)
    return
  }

  if (value.source === 'header') {
    assertString(value.path, `${path}.path`)
    assertString(value.expected, `${path}.expected`)
    if (!value.path.trim() || (value.operator !== 'equals' && value.operator !== 'contains' && value.operator !== 'matches')) {
      throw new Error(`Invalid workspace: ${path} has an invalid header assertion.`)
    }
    return
  }

  if (value.source === 'body') {
    assertString(value.expected, `${path}.expected`)
    if (value.operator !== 'contains' && value.operator !== 'matches') {
      throw new Error(`Invalid workspace: ${path} has an invalid body assertion.`)
    }
    return
  }

  if (value.source === 'json') {
    assertString(value.path, `${path}.path`)
    if (!value.path.trim()) throw new Error(`Invalid workspace: ${path}.path cannot be empty.`)
    if (value.operator === 'exists') return
    if (value.operator === 'matches') {
      assertString(value.expected, `${path}.expected`)
      return
    }
    if (value.operator !== 'equals' && value.operator !== 'contains') {
      throw new Error(`Invalid workspace: ${path}.operator is unsupported.`)
    }
    if (!Object.hasOwn(value, 'expected') || !isJsonValue(value.expected)) {
      throw new Error(`Invalid workspace: ${path}.expected must be a JSON value.`)
    }
    return
  }

  throw new Error(`Invalid workspace: ${path}.source is unsupported.`)
}

function validateStepInputPrompt(value: unknown, path: string): asserts value is StepInputPrompt {
  assertRecord(value, path)
  assertString(value.id, `${path}.id`)
  assertString(value.variable, `${path}.variable`)
  assertString(value.label, `${path}.label`)
  if (!value.variable.trim() || !value.label.trim()) {
    throw new Error(`Invalid workspace: ${path} needs a prompt label and variable name.`)
  }
  if (value.inputType !== undefined && value.inputType !== 'text' && value.inputType !== 'file') {
    throw new Error(`Invalid workspace: ${path}.inputType is unsupported.`)
  }
  if (value.fileMode !== undefined && !['file', 'base64', 'dataUrl'].includes(value.fileMode as string)) {
    throw new Error(`Invalid workspace: ${path}.fileMode is unsupported.`)
  }
  if (value.accept !== undefined) assertString(value.accept, `${path}.accept`)
  if (value.placeholder !== undefined) assertString(value.placeholder, `${path}.placeholder`)
  if (value.bodyField !== undefined) assertString(value.bodyField, `${path}.bodyField`)
  if (value.secret !== undefined) assertBoolean(value.secret, `${path}.secret`)
}

function validateStepPoll(value: unknown, path: string): void {
  assertRecord(value, path)
  assertBoolean(value.enabled, `${path}.enabled`)
  assertInteger(value.intervalMs, `${path}.intervalMs`, 100, 60000)
  assertInteger(value.maxAttempts, `${path}.maxAttempts`, 2, 100)
  if (value.timeoutMs !== undefined) assertInteger(value.timeoutMs, `${path}.timeoutMs`, 500, 600000)
}

function validateStepCondition(value: unknown, path: string): void {
  assertRecord(value, path)
  assertString(value.variable, `${path}.variable`)
  if (!['equals', 'notEquals', 'contains', 'exists', 'notExists'].includes(value.operator as string)) {
    throw new Error(`Invalid workspace: ${path}.operator is unsupported.`)
  }
  if (value.expected !== undefined) assertString(value.expected, `${path}.expected`)
}

function validateSequenceStep(value: unknown, path: string): asserts value is SequenceStep {
  assertRecord(value, path)
  assertString(value.id, `${path}.id`)
  assertString(value.requestId, `${path}.requestId`)
  if (value.disabled !== undefined) assertBoolean(value.disabled, `${path}.disabled`)
  if (value.delayMs !== undefined) assertInteger(value.delayMs, `${path}.delayMs`, 0, 300000)
  if (value.retryCount !== undefined) assertInteger(value.retryCount, `${path}.retryCount`, 0, 10)
  if (value.retryDelayMs !== undefined) assertInteger(value.retryDelayMs, `${path}.retryDelayMs`, 0, 60000)
  if (value.continueOnFailure !== undefined) assertBoolean(value.continueOnFailure, `${path}.continueOnFailure`)
  if (value.poll !== undefined) validateStepPoll(value.poll, `${path}.poll`)
  if (value.runIf !== undefined) validateStepCondition(value.runIf, `${path}.runIf`)
  if (value.prompts !== undefined) {
    assertArray(value.prompts, `${path}.prompts`)
    value.prompts.forEach((entry, index) => validateStepInputPrompt(entry, `${path}.prompts[${index}]`))
  }
  if (value.extractions === undefined) value.extractions = []
  assertArray(value.extractions, `${path}.extractions`)
  value.extractions.forEach((entry, index) => validateExtraction(entry, `${path}.extractions[${index}]`))
  if (value.assertions === undefined) value.assertions = []
  assertArray(value.assertions, `${path}.assertions`)
  value.assertions.forEach((entry, index) => validateAssertion(entry, `${path}.assertions[${index}]`))
}

function validateSequences(value: unknown): asserts value is SequenceDefinition[] {
  assertArray(value, 'sequences')
  value.forEach((sequence, index) => {
    const path = `sequences[${index}]`
    assertRecord(sequence, path)
    assertString(sequence.id, `${path}.id`)
    assertString(sequence.name, `${path}.name`)
    if (sequence.description !== undefined) assertString(sequence.description, `${path}.description`)
    assertArray(sequence.steps, `${path}.steps`)
    sequence.steps.forEach((step, stepIndex) => validateSequenceStep(step, `${path}.steps[${stepIndex}]`))
  })
}

export function validateExecuteSequenceInput(value: unknown): asserts value is ExecuteSequenceInput {
  assertRecord(value, 'sequence execution')
  assertString(value.runId, 'sequence execution.runId')
  assertString(value.sequenceId, 'sequence execution.sequenceId')
  if (!value.runId.trim() || value.runId.length > 128 || !value.sequenceId.trim()) {
    throw new Error('Invalid workspace: sequence execution needs valid run and sequence IDs.')
  }
  if (value.dataRows !== undefined) {
    assertArray(value.dataRows, 'sequence execution.dataRows')
    if (value.dataRows.length > 500) {
      throw new Error('Invalid workspace: data-driven batch runs support up to 500 rows per run.')
    }
    value.dataRows.forEach((row, index) => {
      assertRecord(row, `sequence execution.dataRows[${index}]`)
      for (const [key, entry] of Object.entries(row)) {
        assertString(entry, `sequence execution.dataRows[${index}].${key}`)
      }
    })
  }
  if (value.startStepIndex !== undefined) assertInteger(value.startStepIndex, 'sequence execution.startStepIndex', 0, 10000)
  if (value.endStepIndex !== undefined) assertInteger(value.endStepIndex, 'sequence execution.endStepIndex', 0, 10000)
  if (value.seedVariables !== undefined) {
    assertRecord(value.seedVariables, 'sequence execution.seedVariables')
    for (const [key, entry] of Object.entries(value.seedVariables)) {
      assertString(entry, `sequence execution.seedVariables.${key}`)
    }
  }
}

export function validateSequencePromptResponse(value: unknown): asserts value is SequencePromptResponse {
  assertRecord(value, 'sequence prompt response')
  assertString(value.runId, 'sequence prompt response.runId')
  assertString(value.stepId, 'sequence prompt response.stepId')
  assertBoolean(value.cancelled, 'sequence prompt response.cancelled')
  assertRecord(value.values, 'sequence prompt response.values')
  for (const [key, entry] of Object.entries(value.values)) {
    assertString(entry, `sequence prompt response.values.${key}`)
  }
  if (value.fileModes !== undefined) {
    assertRecord(value.fileModes, 'sequence prompt response.fileModes')
    for (const [key, entry] of Object.entries(value.fileModes)) {
      if (!['file', 'base64', 'dataUrl'].includes(entry as string)) {
        throw new Error(`Invalid workspace: sequence prompt response.fileModes.${key} is unsupported.`)
      }
    }
  }
}

function validateFolder(value: unknown, path: string): void {
  assertRecord(value, path)
  assertString(value.id, `${path}.id`)
  assertString(value.name, `${path}.name`)
  if (value.auth !== undefined) validateAuth(value.auth, `${path}.auth`)
  if (value.headers !== undefined) {
    assertArray(value.headers, `${path}.headers`)
    value.headers.forEach((entry, index) => validateKeyValue(entry, `${path}.headers[${index}]`))
  }
  if (value.folders === undefined) value.folders = []
  assertArray(value.folders, `${path}.folders`)
  value.folders.forEach((folder, index) => validateFolder(folder, `${path}.folders[${index}]`))
  if (value.requests === undefined) value.requests = []
  assertArray(value.requests, `${path}.requests`)
  value.requests.forEach((request, index) => validateRequest(request, `${path}.requests[${index}]`))
}

function validateCollections(value: unknown): void {
  assertArray(value, 'collections')
  value.forEach((collection, index) => {
    const path = `collections[${index}]`
    assertRecord(collection, path)
    assertString(collection.id, `${path}.id`)
    assertString(collection.name, `${path}.name`)
    if (collection.description !== undefined) assertString(collection.description, `${path}.description`)
    if (collection.auth !== undefined) validateAuth(collection.auth, `${path}.auth`)
    if (collection.headers !== undefined) {
      assertArray(collection.headers, `${path}.headers`)
      collection.headers.forEach((entry, headerIndex) => validateKeyValue(entry, `${path}.headers[${headerIndex}]`))
    }
    if (collection.folders === undefined) collection.folders = []
    assertArray(collection.folders, `${path}.folders`)
    collection.folders.forEach((folder, folderIndex) => validateFolder(folder, `${path}.folders[${folderIndex}]`))
    if (collection.requests === undefined) collection.requests = []
    assertArray(collection.requests, `${path}.requests`)
    collection.requests.forEach((request, requestIndex) => validateRequest(request, `${path}.requests[${requestIndex}]`))
  })
}

function validateEnvironments(value: unknown): void {
  assertArray(value, 'environments')
  value.forEach((environment, index) => {
    const path = `environments[${index}]`
    assertRecord(environment, path)
    assertString(environment.id, `${path}.id`)
    assertString(environment.name, `${path}.name`)
    assertArray(environment.variables, `${path}.variables`)
    environment.variables.forEach((variable, variableIndex) => {
      const variablePath = `${path}.variables[${variableIndex}]`
      validateKeyValue(variable, variablePath)
      assertBoolean((variable as UnknownRecord).secret, `${variablePath}.secret`)
      const hasValue = (variable as UnknownRecord).hasValue
      if (hasValue !== undefined) assertBoolean(hasValue, `${variablePath}.hasValue`)
      const encryptedValue = (variable as UnknownRecord).encryptedValue
      if (encryptedValue !== undefined) assertString(encryptedValue, `${variablePath}.encryptedValue`)
    })
  })
}

function validateSettings(value: unknown): void {
  assertRecord(value, 'settings')
  if (value.activeEnvironmentId === undefined) value.activeEnvironmentId = null
  if (value.activeEnvironmentId !== null) assertString(value.activeEnvironmentId, 'settings.activeEnvironmentId')
  assertInteger(value.requestTimeoutMs, 'settings.requestTimeoutMs', 1_000, 300_000)
  assertInteger(value.historyLimit, 'settings.historyLimit', 0, 10_000)
  assertInteger(value.reportRetention, 'settings.reportRetention', 0, 10_000)
  if (value.autoSave !== undefined) assertBoolean(value.autoSave, 'settings.autoSave')
  if (value.enableCookieJar !== undefined) assertBoolean(value.enableCookieJar, 'settings.enableCookieJar')
  if (value.allowInsecureTls !== undefined) assertBoolean(value.allowInsecureTls, 'settings.allowInsecureTls')
  if (value.proxyUrl !== undefined) assertString(value.proxyUrl, 'settings.proxyUrl')
}

export function validateWorkspaceData(value: unknown): asserts value is WorkspaceData {
  assertRecord(value, 'workspace')
  validateSettings(value.settings)
  validateCollections(value.collections)
  validateEnvironments(value.environments)
  validateSequences(value.sequences)
}

export function validateSaveWorkspaceInput(value: unknown): asserts value is SaveWorkspaceInput {
  assertRecord(value, 'input')
  validateCollections(value.collections)
  validateEnvironments(value.environments)
  validateSequences(value.sequences)
  validateSettings(value.settings)
  assertRecord(value.secretChanges, 'secretChanges')
  Object.entries(value.secretChanges).forEach(([id, secret]) => {
    if (secret !== null) assertString(secret, `secretChanges.${id}`)
  })
}
