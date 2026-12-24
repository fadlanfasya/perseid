import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { Collection, Environment, RequestDefinition, RequestScripts } from '../shared/domain'
import { HTTP_METHODS } from '../shared/domain'
import { generateCodeSnippet, SNIPPET_LANGUAGES, type SnippetLanguage } from '../shared/code-snippets'
import { importCollectionContent } from '../shared/collection-import'
import { resolveEffectiveRequest } from '../shared/inheritance'
import type { ScriptExecutionSummary } from '../shared/ipc'
import { exportReportAsJunitXml, exportReportAsMarkdown } from '../shared/report-export'
import type { WorkspaceData } from '../shared/storage'
import type { SequenceDefinition } from '../shared/testing'
import { CookieJar } from '../main/cookie-jar'
import { executeHttpRequest } from '../main/http-engine'
import { runRequestScript } from '../main/script-runner'
import { redactDeep } from '../main/secrets'
import { executeSequence } from '../main/sequence-runner'
import { McpServer } from './protocol'
import {
  buildHeadlessRuntime,
  countCollectionTree,
  createHeadlessWorkspaceStore,
  ensureFolderPath,
  findCollection,
  findEnvironment,
  findRequestLocation,
  findSequence,
  flattenRequests,
  isRecord,
  normalizeAuth,
  normalizeHttpMethod,
  normalizeKeyValues,
  normalizeRequestBody,
  normalizeSequenceSteps,
  normalizeTimeout,
  sanitizeStringRecord
} from './workspace-helpers'

export interface PerseidMcpServerOptions {
  workspacePath: string
  defaultEnvironment?: string
  allowInsecureTls?: boolean
  proxyUrl?: string
  env?: NodeJS.ProcessEnv
  fetchRequest?: typeof fetch
  version?: string
}

const SERVER_INSTRUCTIONS = [
  'Perseid is a local-first API client and sequential API testing workspace.',
  'Use the read tools to inspect collections, saved requests, environments, sequences, history, and run reports.',
  'Use send_saved_request, send_http_request, and run_sequence to execute HTTP requests and multi-step API test sequences.',
  'Use save_request, create_collection, upsert_environment, save_sequence, and import_collection to manage the workspace.',
  'OS-encrypted secrets are never exposed in plaintext; supply runtime secret values via PERSEID_VAR_<KEY> environment variables or the per-call "variables" parameter.'
].join(' ')

function asOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a string.`)
  }
  return value
}

function asRequiredString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${fieldName} must be a non-empty string.`)
  }
  return value.trim()
}

function asOptionalBoolean(value: unknown, fieldName: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw new Error(`${fieldName} must be a boolean.`)
  }
  return value
}

function asOptionalPositiveInt(value: unknown, fieldName: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${fieldName} must be an integer between ${min} and ${max}.`)
  }
  return value
}

function normalizeScripts(value: unknown): RequestScripts | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) {
    throw new Error('scripts must be an object with optional "preRequest" and "postResponse" strings.')
  }
  const preRequest = value.preRequest !== undefined ? asOptionalString(value.preRequest, 'scripts.preRequest') : undefined
  const postResponse = value.postResponse !== undefined ? asOptionalString(value.postResponse, 'scripts.postResponse') : undefined
  if (!preRequest?.trim() && !postResponse?.trim()) return undefined
  return {
    ...(preRequest?.trim() ? { preRequest } : {}),
    ...(postResponse?.trim() ? { postResponse } : {})
  }
}

function formatEnvironmentPublic(environment: Environment, activeId: string | null, envMap: NodeJS.ProcessEnv) {
  return {
    id: environment.id,
    name: environment.name,
    active: environment.id === activeId,
    variables: environment.variables.map((variable) => ({
      id: variable.id,
      key: variable.key,
      enabled: variable.enabled,
      secret: variable.secret,
      ...(variable.secret
        ? {
            hasStoredSecret: Boolean(variable.hasValue),
            hasRuntimeOverride: Boolean(variable.key && envMap[`PERSEID_VAR_${variable.key}`] !== undefined)
          }
        : { value: variable.value })
    }))
  }
}

export function createPerseidMcpServer(options: PerseidMcpServerOptions): McpServer {
  const workspacePath = path.resolve(options.workspacePath)
  const store = createHeadlessWorkspaceStore(workspacePath)
  const envMap = options.env ?? process.env
  const sessionCookieJar = new CookieJar()

  const server = new McpServer({
    serverInfo: {
      name: 'perseid',
      version: options.version ?? '0.2.0'
    },
    instructions: SERVER_INSTRUCTIONS
  })

  const saveWorkspace = (workspace: WorkspaceData): Promise<WorkspaceData> =>
    store.save({
      settings: workspace.settings,
      collections: workspace.collections,
      environments: workspace.environments,
      sequences: workspace.sequences,
      secretChanges: {}
    })

  // ============================================================================
  // Resources (read-only live views of workspace data)
  // ============================================================================

  server.registerResource(
    {
      uri: 'perseid://workspace',
      name: 'Perseid Workspace',
      description: 'Current Perseid workspace settings, collections, environments (secrets redacted), and sequences.',
      mimeType: 'application/json'
    },
    async () => JSON.stringify(await store.load(), null, 2)
  )

  server.registerResource(
    {
      uri: 'perseid://collections',
      name: 'Perseid Collections',
      description: 'All collections, nested folders, and saved requests in the Perseid workspace.',
      mimeType: 'application/json'
    },
    async () => JSON.stringify((await store.load()).collections, null, 2)
  )

  server.registerResource(
    {
      uri: 'perseid://environments',
      name: 'Perseid Environments',
      description: 'All environments and variable definitions (secret values always omitted).',
      mimeType: 'application/json'
    },
    async () => {
      const workspace = await store.load()
      return JSON.stringify(
        workspace.environments.map((env) => formatEnvironmentPublic(env, workspace.settings.activeEnvironmentId, envMap)),
        null,
        2
      )
    }
  )

  server.registerResource(
    {
      uri: 'perseid://sequences',
      name: 'Perseid Sequences',
      description: 'All sequential API test definitions in the Perseid workspace.',
      mimeType: 'application/json'
    },
    async () => JSON.stringify((await store.load()).sequences, null, 2)
  )

  server.registerResource(
    {
      uri: 'perseid://history',
      name: 'Perseid Request History',
      description: 'Recent redacted HTTP request history entries.',
      mimeType: 'application/json'
    },
    async () => JSON.stringify(await store.getHistory(), null, 2)
  )

  server.registerResource(
    {
      uri: 'perseid://reports',
      name: 'Perseid Sequence Run Reports',
      description: 'Recent redacted sequence execution reports.',
      mimeType: 'application/json'
    },
    async () => JSON.stringify(await store.getRunReports(), null, 2)
  )

  // ============================================================================
  // Inspection tools (read-only)
  // ============================================================================

  server.registerTool(
    {
      name: 'get_workspace_summary',
      description:
        'Return a high-level overview of the Perseid workspace: path, settings, collections, environments (with secret status), sequences, and history/report counts.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      annotations: {
        title: 'Get Workspace Summary',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => {
      const [workspace, history, reports] = await Promise.all([
        store.load(),
        store.getHistory(),
        store.getRunReports()
      ])
      const activeEnv = workspace.environments.find((e) => e.id === workspace.settings.activeEnvironmentId)
      return {
        workspacePath,
        settings: workspace.settings,
        activeEnvironment: activeEnv ? { id: activeEnv.id, name: activeEnv.name } : null,
        collections: workspace.collections.map((collection) => {
          const counts = countCollectionTree(collection)
          return {
            id: collection.id,
            name: collection.name,
            ...(collection.description ? { description: collection.description } : {}),
            folderCount: counts.folders,
            requestCount: counts.requests
          }
        }),
        environments: workspace.environments.map((env) =>
          formatEnvironmentPublic(env, workspace.settings.activeEnvironmentId, envMap)
        ),
        sequences: workspace.sequences.map((seq) => ({
          id: seq.id,
          name: seq.name,
          ...(seq.description ? { description: seq.description } : {}),
          stepCount: seq.steps.length
        })),
        historyCount: history.length,
        reportCount: reports.length
      }
    }
  )

  server.registerTool(
    {
      name: 'list_requests',
      description: 'List or search saved HTTP requests across all collections and nested folders.',
      inputSchema: {
        type: 'object',
        properties: {
          collection: {
            type: 'string',
            description: 'Optional collection ID or name to filter by.'
          },
          method: {
            type: 'string',
            enum: [...HTTP_METHODS],
            description: 'Optional HTTP method filter.'
          },
          search: {
            type: 'string',
            description: 'Optional case-insensitive substring matched against request name, URL, or description.'
          }
        },
        additionalProperties: false
      },
      annotations: {
        title: 'List Saved Requests',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const workspace = await store.load()
      let collections = workspace.collections
      const collectionFilter = asOptionalString(args.collection, 'collection')?.trim()
      if (collectionFilter) {
        const matched = findCollection(collections, collectionFilter)
        if (!matched) {
          throw new Error(`Collection "${collectionFilter}" was not found.`)
        }
        collections = [matched]
      }

      let items = flattenRequests(collections)
      if (args.method !== undefined) {
        const method = normalizeHttpMethod(args.method)
        items = items.filter((item) => item.method === method)
      }
      const search = asOptionalString(args.search, 'search')?.trim().toLowerCase()
      if (search) {
        items = items.filter(
          (item) =>
            item.name.toLowerCase().includes(search) ||
            item.url.toLowerCase().includes(search) ||
            (item.description?.toLowerCase().includes(search) ?? false)
        )
      }

      return { count: items.length, requests: items }
    }
  )

  server.registerTool(
    {
      name: 'get_request',
      description:
        'Get the full definition of a saved request by ID or name, including its collection/folder location and resolved inherited auth/headers.',
      inputSchema: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description: 'Saved request ID or exact name.'
          }
        },
        required: ['request'],
        additionalProperties: false
      },
      annotations: {
        title: 'Get Saved Request',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const ref = asRequiredString(args.request, 'request')
      const workspace = await store.load()
      const located = findRequestLocation(workspace.collections, ref)
      const resolved = resolveEffectiveRequest(located.request, workspace.collections)
      return {
        collectionId: located.collection.id,
        collectionName: located.collection.name,
        folderPath: located.folderPath,
        request: located.request,
        ...(resolved.inheritedAuth ? { inheritedAuth: resolved.inheritedAuth } : {}),
        inheritedHeaders: resolved.inheritedHeaders
      }
    }
  )

  server.registerTool(
    {
      name: 'list_environments',
      description:
        'List all environments and their variables. Secret variable values are never returned; only hasStoredSecret and hasRuntimeOverride status flags are shown.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      annotations: {
        title: 'List Environments',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => {
      const workspace = await store.load()
      return {
        activeEnvironmentId: workspace.settings.activeEnvironmentId,
        environments: workspace.environments.map((env) =>
          formatEnvironmentPublic(env, workspace.settings.activeEnvironmentId, envMap)
        )
      }
    }
  )

  server.registerTool(
    {
      name: 'list_sequences',
      description: 'List all API test sequences with their ordered step summaries.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false
      },
      annotations: {
        title: 'List Sequences',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async () => {
      const workspace = await store.load()
      const requestById = new Map(flattenRequests(workspace.collections).map((item) => [item.id, item]))
      return {
        count: workspace.sequences.length,
        sequences: workspace.sequences.map((sequence) => ({
          id: sequence.id,
          name: sequence.name,
          ...(sequence.description ? { description: sequence.description } : {}),
          steps: sequence.steps.map((step, index) => {
            const req = requestById.get(step.requestId)
            return {
              index,
              stepId: step.id,
              requestId: step.requestId,
              requestName: req?.name ?? '(missing request)',
              method: req?.method,
              url: req?.url,
              extractionCount: step.extractions.length,
              assertionCount: step.assertions.length
            }
          })
        }))
      }
    }
  )

  server.registerTool(
    {
      name: 'get_sequence',
      description: 'Get the full definition of a sequence by ID or name, including all steps, extractions, and assertions.',
      inputSchema: {
        type: 'object',
        properties: {
          sequence: {
            type: 'string',
            description: 'Sequence ID or name.'
          }
        },
        required: ['sequence'],
        additionalProperties: false
      },
      annotations: {
        title: 'Get Sequence',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const ref = asRequiredString(args.sequence, 'sequence')
      const workspace = await store.load()
      const sequence = findSequence(workspace.sequences, ref)
      if (!sequence) {
        throw new Error(`Sequence "${ref}" was not found.`)
      }
      const requestById = new Map(flattenRequests(workspace.collections).map((item) => [item.id, item]))
      return {
        sequence,
        resolvedRequests: sequence.steps.map((step) => ({
          stepId: step.id,
          requestId: step.requestId,
          request: requestById.get(step.requestId) ?? null
        }))
      }
    }
  )

  server.registerTool(
    {
      name: 'get_history',
      description: 'Retrieve recent redacted HTTP request history entries from the Perseid workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Maximum number of recent entries to return (default: 20).'
          },
          search: {
            type: 'string',
            description: 'Optional case-insensitive filter on request name, method, or URL.'
          }
        },
        additionalProperties: false
      },
      annotations: {
        title: 'Get Request History',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const limit = asOptionalPositiveInt(args.limit, 'limit', 1, 200) ?? 20
      const search = asOptionalString(args.search, 'search')?.trim().toLowerCase()
      let entries = await store.getHistory()
      if (search) {
        entries = entries.filter(
          (entry) =>
            entry.request.name.toLowerCase().includes(search) ||
            entry.request.url.toLowerCase().includes(search) ||
            entry.request.method.toLowerCase().includes(search)
        )
      }
      const sliced = entries.slice(0, limit)
      return { totalMatched: entries.length, count: sliced.length, entries: sliced }
    }
  )

  server.registerTool(
    {
      name: 'get_run_reports',
      description: 'Retrieve saved sequence run reports, optionally filtered by sequence and formatted as JSON, Markdown, or JUnit XML.',
      inputSchema: {
        type: 'object',
        properties: {
          sequence: {
            type: 'string',
            description: 'Optional sequence ID or name filter.'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            description: 'Maximum number of reports to return (default: 10).'
          },
          format: {
            type: 'string',
            enum: ['json', 'markdown', 'junit'],
            description: 'Optional output format (default: json). When markdown or junit, includes formatted strings alongside metadata.'
          }
        },
        additionalProperties: false
      },
      annotations: {
        title: 'Get Sequence Run Reports',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const limit = asOptionalPositiveInt(args.limit, 'limit', 1, 100) ?? 10
      const format = asOptionalString(args.format, 'format') ?? 'json'
      if (!['json', 'markdown', 'junit'].includes(format)) {
        throw new Error('format must be "json", "markdown", or "junit".')
      }

      let reports = await store.getRunReports()
      const sequenceFilter = asOptionalString(args.sequence, 'sequence')?.trim()
      if (sequenceFilter) {
        const lower = sequenceFilter.toLowerCase()
        reports = reports.filter(
          (report) => report.sequenceId === sequenceFilter || report.sequenceName.toLowerCase() === lower
        )
      }
      const sliced = reports.slice(0, limit)

      if (format === 'markdown') {
        return {
          count: sliced.length,
          reports: sliced.map((report) => ({
            id: report.id,
            sequenceId: report.sequenceId,
            sequenceName: report.sequenceName,
            status: report.status,
            startedAt: report.startedAt,
            markdown: exportReportAsMarkdown(report)
          }))
        }
      }
      if (format === 'junit') {
        return {
          count: sliced.length,
          reports: sliced.map((report) => ({
            id: report.id,
            sequenceId: report.sequenceId,
            sequenceName: report.sequenceName,
            status: report.status,
            startedAt: report.startedAt,
            junitXml: exportReportAsJunitXml(report)
          }))
        }
      }
      return { totalMatched: reports.length, count: sliced.length, reports: sliced }
    }
  )

  server.registerTool(
    {
      name: 'export_request_snippet',
      description: 'Generate a ready-to-run code snippet (cURL, JS fetch, axios, Python requests, Go net/http, or raw HTTP) for a saved request.',
      inputSchema: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description: 'Saved request ID or name.'
          },
          language: {
            type: 'string',
            enum: SNIPPET_LANGUAGES.map((entry) => entry.id),
            description: 'Target snippet language (default: curl).'
          },
          environment: {
            type: 'string',
            description: 'Optional environment ID or name for resolving non-secret variables.'
          },
          resolveVariables: {
            type: 'boolean',
            description: 'Whether to resolve non-secret {{variables}} in the snippet (default: false; secrets always stay placeholders).'
          }
        },
        required: ['request'],
        additionalProperties: false
      },
      annotations: {
        title: 'Export Request Code Snippet',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const ref = asRequiredString(args.request, 'request')
      const language = (asOptionalString(args.language, 'language') ?? 'curl') as SnippetLanguage
      if (!SNIPPET_LANGUAGES.some((entry) => entry.id === language)) {
        throw new Error(`Unsupported language "${language}".`)
      }
      const resolveVariables = asOptionalBoolean(args.resolveVariables, 'resolveVariables') ?? false
      const workspace = await store.load()
      const located = findRequestLocation(workspace.collections, ref)
      const effective = resolveEffectiveRequest(located.request, workspace.collections).effectiveRequest

      const envRef = asOptionalString(args.environment, 'environment') ?? options.defaultEnvironment
      const environment = envRef
        ? findEnvironment(workspace.environments, envRef)
        : workspace.environments.find((entry) => entry.id === workspace.settings.activeEnvironmentId)
      if (envRef && !environment) {
        throw new Error(`Environment "${envRef}" was not found.`)
      }

      const snippet = generateCodeSnippet(effective, language, { environment, resolveVariables })
      return {
        requestId: located.request.id,
        requestName: located.request.name,
        ...snippet
      }
    }
  )

  // ============================================================================
  // Execution tools (HTTP requests & sequences)
  // ============================================================================

  const executeSingleRequest = async (params: {
    request: RequestDefinition
    workspace: WorkspaceData
    environment?: string
    variables?: Record<string, string>
    persistHistory: boolean
    insecure?: boolean
    proxyUrl?: string
  }) => {
    const resolvedRuntime = buildHeadlessRuntime(params.workspace, {
      environmentIdOrName: params.environment,
      defaultEnvironment: options.defaultEnvironment,
      variables: params.variables,
      env: envMap,
      cookieJar: params.workspace.settings.enableCookieJar === false ? undefined : sessionCookieJar,
      allowInsecureTls: params.insecure ?? options.allowInsecureTls,
      proxyUrl: params.proxyUrl ?? options.proxyUrl
    })

    const effectiveRequest = resolveEffectiveRequest(params.request, params.workspace.collections).effectiveRequest
    const runtime = resolvedRuntime.runtime
    const mutableVariables = new Map(runtime.variables)
    const mutableSecretKeys = new Set(runtime.secretKeys ?? [])
    const extraSecrets = new Set<string>(runtime.secretValues)
    const warnings: string[] = []
    const scriptResult: ScriptExecutionSummary = {}
    let workspaceUpdated = false

    const applyMutations = async (
      mutations: ReturnType<typeof runRequestScript>['mutations']
    ): Promise<void> => {
      if (mutations.length === 0) return
      const nonSecretMutations = mutations.filter((mutation) => {
        if (mutation.action === 'unset') return true
        const isSecret = mutation.secret === true || (mutation.secret === undefined && mutableSecretKeys.has(mutation.key))
        if (isSecret) {
          mutableSecretKeys.add(mutation.key)
          if (mutation.value !== undefined) {
            mutableVariables.set(mutation.key, mutation.value)
            if (mutation.value) extraSecrets.add(mutation.value)
          }
          warnings.push(
            `Script updated secret variable "${mutation.key}" in memory only; OS-encrypted secrets cannot be persisted outside the Perseid desktop app.`
          )
          return false
        }
        return true
      })

      // Always reflect mutations in memory for the current execution.
      for (const mutation of nonSecretMutations) {
        if (mutation.action === 'unset') {
          mutableVariables.delete(mutation.key)
        } else {
          mutableVariables.set(mutation.key, mutation.value ?? '')
        }
      }

      // Persist non-secret mutations to the active environment if no alternate env was explicitly selected.
      const usingActiveEnv =
        !params.environment ||
        (resolvedRuntime.environment && resolvedRuntime.environment.id === params.workspace.settings.activeEnvironmentId)
      if (usingActiveEnv && nonSecretMutations.length > 0) {
        const applied = await store.applyEnvironmentMutations(nonSecretMutations)
        if (applied.changed) workspaceUpdated = true
      }
    }

    const preCode = effectiveRequest.scripts?.preRequest?.trim()
    if (preCode) {
      const preOut = runRequestScript({
        phase: 'preRequest',
        code: preCode,
        request: effectiveRequest,
        variables: mutableVariables,
        secretKeys: mutableSecretKeys,
        existingSecretValues: extraSecrets
      })
      scriptResult.preRequest = preOut.result
      preOut.secretValues.forEach((value) => extraSecrets.add(value))
      await applyMutations(preOut.mutations)
    }

    const executionRuntime = {
      ...runtime,
      variables: mutableVariables,
      secretKeys: mutableSecretKeys,
      secretValues: [...extraSecrets]
    }

    const runId = randomUUID()
    const startedAt = new Date().toISOString()
    const result = await executeHttpRequest(effectiveRequest, executionRuntime, undefined, options.fetchRequest)
    result.redactionValues.forEach((value) => extraSecrets.add(value))

    const postCode = effectiveRequest.scripts?.postResponse?.trim()
    if (postCode && !result.cancelled) {
      const postOut = runRequestScript({
        phase: 'postResponse',
        code: postCode,
        request: effectiveRequest,
        response: result.response,
        variables: mutableVariables,
        secretKeys: mutableSecretKeys,
        existingSecretValues: extraSecrets
      })
      scriptResult.postResponse = postOut.result
      postOut.secretValues.forEach((value) => extraSecrets.add(value))
      await applyMutations(postOut.mutations)
    }

    const redactedResponse = redactDeep(result.response, extraSecrets)

    if (params.persistHistory) {
      await store.appendHistory(
        {
          id: runId,
          request: params.request,
          response: redactedResponse,
          startedAt
        },
        params.workspace.settings.historyLimit,
        extraSecrets
      )
    }

    return {
      runId,
      startedAt,
      requestId: params.request.id,
      requestName: params.request.name,
      method: effectiveRequest.method,
      url: redactDeep(effectiveRequest.url, extraSecrets),
      environment: resolvedRuntime.environment?.name ?? null,
      response: redactedResponse,
      cancelled: result.cancelled,
      ...(scriptResult.preRequest || scriptResult.postResponse ? { scriptResult: redactDeep(scriptResult, extraSecrets) } : {}),
      ...(workspaceUpdated ? { workspaceUpdated: true } : {}),
      ...(resolvedRuntime.missingSecrets.length > 0
        ? {
            missingSecretOverrides: resolvedRuntime.missingSecrets
          }
        : {}),
      ...(warnings.length > 0 ? { warnings } : {})
    }
  }

  server.registerTool(
    {
      name: 'send_saved_request',
      description:
        'Execute a saved Perseid request by ID or name, applying inherited headers/auth, {{variables}}, pre-request & post-response scripts, and secret redaction.',
      inputSchema: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description: 'Saved request ID or exact name.'
          },
          environment: {
            type: 'string',
            description: 'Optional environment ID or name (defaults to the active workspace environment).'
          },
          variables: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional per-call variable or secret overrides (key -> string value).'
          },
          timeoutMs: {
            type: 'integer',
            minimum: 1000,
            maximum: 300000,
            description: 'Optional per-call timeout override in milliseconds.'
          },
          persistHistory: {
            type: 'boolean',
            description: 'Whether to save this run to Perseid history.json (default: true).'
          },
          insecure: {
            type: 'boolean',
            description: 'Allow self-signed HTTPS certificates for dev/staging endpoints (default: workspace setting).'
          },
          proxyUrl: {
            type: 'string',
            description: 'Optional HTTP/HTTPS proxy URL override.'
          }
        },
        required: ['request'],
        additionalProperties: false
      },
      annotations: {
        title: 'Send Saved Request',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (args) => {
      const ref = asRequiredString(args.request, 'request')
      const workspace = await store.load()
      const located = findRequestLocation(workspace.collections, ref)
      const timeoutOverride = args.timeoutMs !== undefined ? normalizeTimeout(args.timeoutMs, located.request.timeoutMs) : undefined
      const requestToRun: RequestDefinition = timeoutOverride
        ? { ...located.request, timeoutMs: timeoutOverride }
        : located.request

      return executeSingleRequest({
        request: requestToRun,
        workspace,
        environment: asOptionalString(args.environment, 'environment'),
        variables: sanitizeStringRecord(args.variables, 'variables'),
        persistHistory: asOptionalBoolean(args.persistHistory, 'persistHistory') ?? true,
        insecure: asOptionalBoolean(args.insecure, 'insecure'),
        proxyUrl: asOptionalString(args.proxyUrl, 'proxyUrl')
      })
    }
  )

  server.registerTool(
    {
      name: 'send_http_request',
      description:
        'Execute an ad-hoc HTTP/HTTPS request without saving it to a collection. Supports {{variables}} from a Perseid environment, headers, query params, bodies, and auth.',
      inputSchema: {
        type: 'object',
        properties: {
          method: {
            type: 'string',
            enum: [...HTTP_METHODS],
            description: 'HTTP method (default: GET).'
          },
          url: {
            type: 'string',
            description: 'Target HTTP/HTTPS URL (may include {{variables}}).'
          },
          name: {
            type: 'string',
            description: 'Optional display name for history logging.'
          },
          query: {
            description: 'Query parameters as { key: value } map or array of { key, value, enabled? }.'
          },
          headers: {
            description: 'HTTP headers as { key: value } map or array of { key, value, enabled? }.'
          },
          body: {
            description: 'Request body: string, JSON object, or Perseid RequestBody ({ type: "none"|"raw"|"graphql"|"urlencoded"|"multipart", ... }).'
          },
          auth: {
            type: 'object',
            description: 'Optional Perseid AuthConfig ({ type: "none"|"basic"|"bearer"|"apiKey", ... }).'
          },
          environment: {
            type: 'string',
            description: 'Optional environment ID or name for {{variables}}.'
          },
          variables: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional per-call variable or secret overrides.'
          },
          timeoutMs: {
            type: 'integer',
            minimum: 1000,
            maximum: 300000,
            description: 'Request timeout in milliseconds (default: workspace requestTimeoutMs).'
          },
          persistHistory: {
            type: 'boolean',
            description: 'Whether to save this ad-hoc request to history.json (default: false).'
          },
          insecure: {
            type: 'boolean',
            description: 'Allow self-signed HTTPS certificates.'
          },
          proxyUrl: {
            type: 'string',
            description: 'Optional proxy URL override.'
          }
        },
        required: ['url'],
        additionalProperties: false
      },
      annotations: {
        title: 'Send Ad-Hoc HTTP Request',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (args) => {
      const workspace = await store.load()
      const url = asRequiredString(args.url, 'url')
      const method = normalizeHttpMethod(args.method, 'GET')
      const envRef = asOptionalString(args.environment, 'environment') ?? options.defaultEnvironment
      const resolvedEnv = envRef
        ? findEnvironment(workspace.environments, envRef)
        : workspace.environments.find((entry) => entry.id === workspace.settings.activeEnvironmentId)
      if (envRef && !resolvedEnv) {
        throw new Error(`Environment "${envRef}" was not found.`)
      }

      const request: RequestDefinition = {
        id: randomUUID(),
        name: asOptionalString(args.name, 'name')?.trim() || `${method} ${url}`,
        method,
        url,
        query: normalizeKeyValues(args.query, 'query'),
        headers: normalizeKeyValues(args.headers, 'headers'),
        auth: normalizeAuth(args.auth, resolvedEnv),
        body: normalizeRequestBody(args.body),
        timeoutMs: normalizeTimeout(args.timeoutMs, workspace.settings.requestTimeoutMs)
      }

      return executeSingleRequest({
        request,
        workspace,
        environment: asOptionalString(args.environment, 'environment'),
        variables: sanitizeStringRecord(args.variables, 'variables'),
        persistHistory: asOptionalBoolean(args.persistHistory, 'persistHistory') ?? false,
        insecure: asOptionalBoolean(args.insecure, 'insecure'),
        proxyUrl: asOptionalString(args.proxyUrl, 'proxyUrl')
      })
    }
  )

  server.registerTool(
    {
      name: 'run_sequence',
      description:
        'Execute a saved Perseid API test sequence by ID or name, evaluating extractions and assertions across steps (and optional data-driven rows).',
      inputSchema: {
        type: 'object',
        properties: {
          sequence: {
            type: 'string',
            description: 'Sequence ID or name.'
          },
          environment: {
            type: 'string',
            description: 'Optional environment ID or name (defaults to the active workspace environment).'
          },
          variables: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Optional runtime variable or secret overrides.'
          },
          dataRows: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: { type: 'string' }
            },
            description: 'Optional data-driven iteration rows (each row is a key -> string map; up to 500 rows).'
          },
          persistReport: {
            type: 'boolean',
            description: 'Whether to save the run report to run-reports.json (default: true).'
          },
          persistHistory: {
            type: 'boolean',
            description: 'Whether to also log individual step HTTP calls to history.json (default: false).'
          },
          reportFormat: {
            type: 'string',
            enum: ['json', 'markdown', 'junit'],
            description: 'Output format (default: json). Markdown and junit include the formatted report text alongside the summary.'
          },
          insecure: {
            type: 'boolean',
            description: 'Allow self-signed HTTPS certificates.'
          },
          proxyUrl: {
            type: 'string',
            description: 'Optional proxy URL override.'
          }
        },
        required: ['sequence'],
        additionalProperties: false
      },
      annotations: {
        title: 'Run Sequence',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      }
    },
    async (args) => {
      const ref = asRequiredString(args.sequence, 'sequence')
      const workspace = await store.load()
      const sequence = findSequence(workspace.sequences, ref)
      if (!sequence) {
        throw new Error(`Sequence "${ref}" was not found.`)
      }

      const reportFormat = asOptionalString(args.reportFormat, 'reportFormat') ?? 'json'
      if (!['json', 'markdown', 'junit'].includes(reportFormat)) {
        throw new Error('reportFormat must be "json", "markdown", or "junit".')
      }

      let dataRows: Array<Record<string, string>> | undefined
      if (args.dataRows !== undefined) {
        if (!Array.isArray(args.dataRows) || args.dataRows.length > 500) {
          throw new Error('dataRows must be an array of up to 500 row objects.')
        }
        dataRows = args.dataRows.map((row, index) => sanitizeStringRecord(row, `dataRows[${index}]`) ?? {})
      }

      const resolvedRuntime = buildHeadlessRuntime(workspace, {
        environmentIdOrName: asOptionalString(args.environment, 'environment'),
        defaultEnvironment: options.defaultEnvironment,
        variables: sanitizeStringRecord(args.variables, 'variables'),
        env: envMap,
        allowInsecureTls: asOptionalBoolean(args.insecure, 'insecure') ?? options.allowInsecureTls,
        proxyUrl: asOptionalString(args.proxyUrl, 'proxyUrl') ?? options.proxyUrl
      })

      const persistHistory = asOptionalBoolean(args.persistHistory, 'persistHistory') ?? false
      const persistReport = asOptionalBoolean(args.persistReport, 'persistReport') ?? true

      const report = await executeSequence({
        runId: randomUUID(),
        sequence,
        collections: workspace.collections,
        runtime: resolvedRuntime.runtime,
        dataRows,
        fetchRequest: options.fetchRequest,
        ...(persistHistory
          ? {
              onRequestComplete: async (entry, secrets) => {
                await store.appendHistory(entry, workspace.settings.historyLimit, secrets)
              }
            }
          : {})
      })

      if (persistReport) {
        await store.appendRunReport(report, workspace.settings.reportRetention, resolvedRuntime.runtime.secretValues)
      }

      const passedSteps = report.steps.filter((step) => step.status === 'passed').length
      const summary = {
        status: report.status,
        sequenceId: report.sequenceId,
        sequenceName: report.sequenceName,
        environment: resolvedRuntime.environment?.name ?? null,
        passedSteps,
        totalSteps: report.steps.length,
        durationMs: report.durationMs,
        ...(resolvedRuntime.missingSecrets.length > 0 ? { missingSecretOverrides: resolvedRuntime.missingSecrets } : {})
      }

      if (reportFormat === 'markdown') {
        return { ...summary, markdown: exportReportAsMarkdown(report) }
      }
      if (reportFormat === 'junit') {
        return { ...summary, junitXml: exportReportAsJunitXml(report) }
      }
      return { ...summary, report }
    }
  )

  // ============================================================================
  // Workspace authoring & import tools
  // ============================================================================

  server.registerTool(
    {
      name: 'create_collection',
      description: 'Create a new collection in the Perseid workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'Collection name.'
          },
          description: {
            type: 'string',
            description: 'Optional collection description.'
          },
          headers: {
            description: 'Optional collection-level inherited headers as { key: value } map or KeyValue array.'
          },
          auth: {
            type: 'object',
            description: 'Optional collection-level inherited AuthConfig.'
          }
        },
        required: ['name'],
        additionalProperties: false
      },
      annotations: {
        title: 'Create Collection',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const name = asRequiredString(args.name, 'name')
      const workspace = await store.load()
      const activeEnv = workspace.environments.find((e) => e.id === workspace.settings.activeEnvironmentId)
      const description = asOptionalString(args.description, 'description')?.trim()
      const headers = args.headers !== undefined ? normalizeKeyValues(args.headers, 'headers') : undefined
      const auth = args.auth !== undefined ? normalizeAuth(args.auth, activeEnv) : undefined

      const collection: Collection = {
        id: randomUUID(),
        name,
        ...(description ? { description } : {}),
        ...(auth ? { auth } : {}),
        ...(headers && headers.length > 0 ? { headers } : {}),
        folders: [],
        requests: []
      }

      workspace.collections.push(collection)
      await saveWorkspace(workspace)
      return { created: true, collection }
    }
  )

  server.registerTool(
    {
      name: 'delete_collection',
      description: 'Delete a collection by ID or name (along with its nested folders and requests).',
      inputSchema: {
        type: 'object',
        properties: {
          collection: {
            type: 'string',
            description: 'Collection ID or name.'
          }
        },
        required: ['collection'],
        additionalProperties: false
      },
      annotations: {
        title: 'Delete Collection',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const ref = asRequiredString(args.collection, 'collection')
      const workspace = await store.load()
      const matched = findCollection(workspace.collections, ref)
      if (!matched) {
        throw new Error(`Collection "${ref}" was not found.`)
      }
      const counts = countCollectionTree(matched)
      workspace.collections = workspace.collections.filter((entry) => entry.id !== matched.id)
      await saveWorkspace(workspace)
      return {
        deleted: true,
        collectionId: matched.id,
        collectionName: matched.name,
        removedFolders: counts.folders,
        removedRequests: counts.requests
      }
    }
  )

  server.registerTool(
    {
      name: 'save_request',
      description:
        'Create a new saved request in a collection/folder, or update an existing request when "requestId" is provided.',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: {
            type: 'string',
            description: 'Existing request ID to update. Omit to create a new request.'
          },
          collection: {
            type: 'string',
            description: 'Target collection ID or name (required when creating a new request; auto-created if not found when createCollectionIfMissing is true).'
          },
          createCollectionIfMissing: {
            type: 'boolean',
            description: 'When creating a request, create the named collection automatically if it does not exist (default: true).'
          },
          folderPath: {
            type: 'string',
            description: 'Optional slash-separated folder path inside the collection (e.g. "Users/Admin"). Missing folders are created automatically.'
          },
          name: {
            type: 'string',
            description: 'Request name (required when creating).'
          },
          description: {
            type: 'string',
            description: 'Optional request description.'
          },
          method: {
            type: 'string',
            enum: [...HTTP_METHODS],
            description: 'HTTP method (default: GET on create, preserved on update).'
          },
          url: {
            type: 'string',
            description: 'Request URL (required when creating).'
          },
          query: {
            description: 'Query parameters as { key: value } map or KeyValue array.'
          },
          headers: {
            description: 'Headers as { key: value } map or KeyValue array.'
          },
          auth: {
            type: 'object',
            description: 'AuthConfig ({ type: "none"|"inherit"|"basic"|"bearer"|"apiKey", ... }).'
          },
          body: {
            description: 'RequestBody object, JSON object, or string.'
          },
          scripts: {
            type: 'object',
            properties: {
              preRequest: { type: 'string' },
              postResponse: { type: 'string' }
            },
            description: 'Optional pre-request and post-response JS scripts.'
          },
          timeoutMs: {
            type: 'integer',
            minimum: 1000,
            maximum: 300000,
            description: 'Request timeout in milliseconds.'
          }
        },
        additionalProperties: false
      },
      annotations: {
        title: 'Save Request',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const workspace = await store.load()
      const activeEnv = workspace.environments.find((e) => e.id === workspace.settings.activeEnvironmentId)
      const requestId = asOptionalString(args.requestId, 'requestId')?.trim()

      if (requestId) {
        const located = findRequestLocation(workspace.collections, requestId)
        const existing = located.request
        const updated: RequestDefinition = {
          ...existing,
          ...(args.name !== undefined ? { name: asRequiredString(args.name, 'name') } : {}),
          ...(args.description !== undefined
            ? { description: asOptionalString(args.description, 'description')?.trim() || undefined }
            : {}),
          ...(args.method !== undefined ? { method: normalizeHttpMethod(args.method, existing.method) } : {}),
          ...(args.url !== undefined ? { url: asRequiredString(args.url, 'url') } : {}),
          ...(args.query !== undefined ? { query: normalizeKeyValues(args.query, 'query') } : {}),
          ...(args.headers !== undefined ? { headers: normalizeKeyValues(args.headers, 'headers') } : {}),
          ...(args.auth !== undefined ? { auth: normalizeAuth(args.auth, activeEnv) } : {}),
          ...(args.body !== undefined ? { body: normalizeRequestBody(args.body) } : {}),
          ...(args.scripts !== undefined ? { scripts: normalizeScripts(args.scripts) } : {}),
          ...(args.timeoutMs !== undefined ? { timeoutMs: normalizeTimeout(args.timeoutMs, existing.timeoutMs) } : {})
        }
        if (updated.description === undefined) delete updated.description
        if (updated.scripts === undefined) delete updated.scripts

        const idx = located.parent.requests.findIndex((entry) => entry.id === existing.id)
        located.parent.requests[idx] = updated
        await saveWorkspace(workspace)
        return {
          created: false,
          collectionId: located.collection.id,
          collectionName: located.collection.name,
          folderPath: located.folderPath,
          request: updated
        }
      }

      const collectionRef = asRequiredString(args.collection, 'collection')
      const name = asRequiredString(args.name, 'name')
      const url = asRequiredString(args.url, 'url')
      const createIfMissing = asOptionalBoolean(args.createCollectionIfMissing, 'createCollectionIfMissing') ?? true

      let collection = findCollection(workspace.collections, collectionRef)
      if (!collection) {
        if (!createIfMissing) {
          throw new Error(`Collection "${collectionRef}" was not found.`)
        }
        collection = {
          id: randomUUID(),
          name: collectionRef,
          folders: [],
          requests: []
        }
        workspace.collections.push(collection)
      }

      const folderPath = asOptionalString(args.folderPath, 'folderPath')
      const targetContainer = ensureFolderPath(collection, folderPath)
      const description = asOptionalString(args.description, 'description')?.trim()
      const scripts = normalizeScripts(args.scripts)

      const created: RequestDefinition = {
        id: randomUUID(),
        name,
        ...(description ? { description } : {}),
        method: normalizeHttpMethod(args.method, 'GET'),
        url,
        query: normalizeKeyValues(args.query, 'query'),
        headers: normalizeKeyValues(args.headers, 'headers'),
        auth: normalizeAuth(args.auth, activeEnv),
        body: normalizeRequestBody(args.body),
        ...(scripts ? { scripts } : {}),
        timeoutMs: normalizeTimeout(args.timeoutMs, workspace.settings.requestTimeoutMs)
      }

      targetContainer.requests.push(created)
      await saveWorkspace(workspace)

      return {
        created: true,
        collectionId: collection.id,
        collectionName: collection.name,
        folderPath: folderPath ? folderPath.split('/').map((s) => s.trim()).filter(Boolean) : [],
        request: created
      }
    }
  )

  server.registerTool(
    {
      name: 'delete_request',
      description: 'Delete a saved request from its collection/folder by ID or exact name.',
      inputSchema: {
        type: 'object',
        properties: {
          request: {
            type: 'string',
            description: 'Request ID or exact name.'
          }
        },
        required: ['request'],
        additionalProperties: false
      },
      annotations: {
        title: 'Delete Request',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const ref = asRequiredString(args.request, 'request')
      const workspace = await store.load()
      const located = findRequestLocation(workspace.collections, ref)
      located.parent.requests = located.parent.requests.filter((entry) => entry.id !== located.request.id)

      const referencingSequences = workspace.sequences
        .filter((seq) => seq.steps.some((step) => step.requestId === located.request.id))
        .map((seq) => ({ id: seq.id, name: seq.name }))

      await saveWorkspace(workspace)
      return {
        deleted: true,
        requestId: located.request.id,
        requestName: located.request.name,
        collectionName: located.collection.name,
        ...(referencingSequences.length > 0 ? { warningReferencingSequences: referencingSequences } : {})
      }
    }
  )

  server.registerTool(
    {
      name: 'upsert_environment',
      description:
        'Create an environment or update/unset non-secret variables in an existing environment. Existing OS-encrypted secrets are preserved untouched.',
      inputSchema: {
        type: 'object',
        properties: {
          environment: {
            type: 'string',
            description: 'Environment ID or name to create or update.'
          },
          set: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Map of non-secret variable keys to values to set/update.'
          },
          variables: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                value: { type: 'string' },
                enabled: { type: 'boolean' },
                secret: { type: 'boolean' }
              },
              required: ['key']
            },
            description: 'Optional list of variable updates (use secret: true without a value to declare a secret placeholder).'
          },
          unset: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional list of variable keys to remove.'
          },
          setActive: {
            type: 'boolean',
            description: 'If true, set this environment as the active workspace environment.'
          }
        },
        required: ['environment'],
        additionalProperties: false
      },
      annotations: {
        title: 'Upsert Environment',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const ref = asRequiredString(args.environment, 'environment')
      const workspace = await store.load()
      let environment = findEnvironment(workspace.environments, ref)
      const created = !environment

      if (!environment) {
        environment = {
          id: randomUUID(),
          name: ref,
          variables: []
        }
        workspace.environments.push(environment)
      }

      const setMap = sanitizeStringRecord(args.set, 'set')
      if (setMap) {
        for (const [rawKey, value] of Object.entries(setMap)) {
          const key = rawKey.trim()
          if (!key) continue
          const existing = environment.variables.find((entry) => entry.key === key)
          if (existing?.secret) {
            throw new Error(
              `Variable "${key}" is marked secret and cannot be set to a plaintext value via MCP. Update it in the Perseid desktop app or supply PERSEID_VAR_${key} at runtime.`
            )
          }
          if (existing) {
            existing.value = value
            existing.enabled = true
          } else {
            environment.variables.push({
              id: randomUUID(),
              key,
              value,
              enabled: true,
              secret: false
            })
          }
        }
      }

      if (args.variables !== undefined) {
        if (!Array.isArray(args.variables)) {
          throw new Error('variables must be an array.')
        }
        for (const [index, raw] of args.variables.entries()) {
          if (!isRecord(raw) || typeof raw.key !== 'string' || !raw.key.trim()) {
            throw new Error(`variables[${index}].key must be a non-empty string.`)
          }
          const key = raw.key.trim()
          const enabled = raw.enabled !== false
          const existing = environment.variables.find((entry) => entry.key === key)
          const isSecret = typeof raw.secret === 'boolean' ? raw.secret : (existing?.secret ?? false)

          if (isSecret) {
            if (typeof raw.value === 'string' && raw.value.length > 0) {
              throw new Error(
                `Secret variable "${key}" cannot store a plaintext value via MCP. Omit "value" to declare/update secret metadata, and supply PERSEID_VAR_${key} at runtime.`
              )
            }
            if (existing) {
              existing.enabled = enabled
              existing.secret = true
              existing.value = ''
            } else {
              environment.variables.push({
                id: randomUUID(),
                key,
                value: '',
                enabled,
                secret: true
              })
            }
          } else {
            const value = raw.value === undefined ? (existing?.value ?? '') : String(raw.value)
            if (existing) {
              existing.value = value
              existing.enabled = enabled
              existing.secret = false
              delete existing.hasValue
            } else {
              environment.variables.push({
                id: randomUUID(),
                key,
                value,
                enabled,
                secret: false
              })
            }
          }
        }
      }

      if (args.unset !== undefined) {
        if (!Array.isArray(args.unset) || !args.unset.every((entry) => typeof entry === 'string')) {
          throw new Error('unset must be an array of variable key strings.')
        }
        const unsetKeys = new Set(args.unset.map((entry) => entry.trim()))
        environment.variables = environment.variables.filter((entry) => !unsetKeys.has(entry.key))
      }

      if (asOptionalBoolean(args.setActive, 'setActive') === true) {
        workspace.settings.activeEnvironmentId = environment.id
      }

      const saved = await saveWorkspace(workspace)
      const savedEnv = saved.environments.find((entry) => entry.id === environment.id)!
      return {
        created,
        environment: formatEnvironmentPublic(savedEnv, saved.settings.activeEnvironmentId, envMap)
      }
    }
  )

  server.registerTool(
    {
      name: 'set_active_environment',
      description: 'Set or clear the active environment in the Perseid workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          environment: {
            type: ['string', 'null'],
            description: 'Environment ID or name, or null to clear the active environment.'
          }
        },
        required: ['environment'],
        additionalProperties: false
      },
      annotations: {
        title: 'Set Active Environment',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false
      }
    },
    async (args) => {
      const workspace = await store.load()
      if (args.environment === null || args.environment === '') {
        workspace.settings.activeEnvironmentId = null
        await saveWorkspace(workspace)
        return { activeEnvironment: null }
      }
      const ref = asRequiredString(args.environment, 'environment')
      const matched = findEnvironment(workspace.environments, ref)
      if (!matched) {
        throw new Error(`Environment "${ref}" was not found.`)
      }
      workspace.settings.activeEnvironmentId = matched.id
      await saveWorkspace(workspace)
      return { activeEnvironment: { id: matched.id, name: matched.name } }
    }
  )

  server.registerTool(
    {
      name: 'save_sequence',
      description:
        'Create a new API test sequence or update an existing sequence (when sequenceId is provided). Each step references a saved request by ID or name and may define extractions and assertions.',
      inputSchema: {
        type: 'object',
        properties: {
          sequenceId: {
            type: 'string',
            description: 'Existing sequence ID to update. Omit to create a new sequence.'
          },
          name: {
            type: 'string',
            description: 'Sequence name (required on create).'
          },
          description: {
            type: 'string',
            description: 'Optional sequence description.'
          },
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                requestId: { type: 'string', description: 'Saved request ID or exact name.' },
                delayMs: { type: 'integer', minimum: 0, maximum: 300000 },
                retryCount: { type: 'integer', minimum: 0, maximum: 10 },
                retryDelayMs: { type: 'integer', minimum: 0, maximum: 60000 },
                continueOnFailure: { type: 'boolean' },
                extractions: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      variable: { type: 'string' },
                      path: { type: 'string' },
                      source: { type: 'string', enum: ['json', 'header'] },
                      secret: { type: 'boolean' }
                    },
                    required: ['variable', 'path', 'source']
                  }
                },
                assertions: {
                  type: 'array',
                  items: {
                    type: 'object',
                    description:
                      'Assertion object: status (equals), responseTime (lessThan), header (equals|contains|matches), body (contains|matches), or json (exists|equals|contains|matches).'
                  }
                }
              },
              required: ['requestId']
            },
            description: 'Ordered list of sequence steps.'
          }
        },
        additionalProperties: false
      },
      annotations: {
        title: 'Save Sequence',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const workspace = await store.load()
      const sequenceId = asOptionalString(args.sequenceId, 'sequenceId')?.trim()

      if (sequenceId) {
        const idx = workspace.sequences.findIndex((entry) => entry.id === sequenceId)
        if (idx < 0) {
          throw new Error(`Sequence "${sequenceId}" was not found.`)
        }
        const existing = workspace.sequences[idx]
        const updated: SequenceDefinition = {
          ...existing,
          ...(args.name !== undefined ? { name: asRequiredString(args.name, 'name') } : {}),
          ...(args.description !== undefined
            ? { description: asOptionalString(args.description, 'description')?.trim() || undefined }
            : {}),
          ...(args.steps !== undefined ? { steps: normalizeSequenceSteps(args.steps, workspace.collections) } : {})
        }
        if (updated.description === undefined) delete updated.description
        workspace.sequences[idx] = updated
        await saveWorkspace(workspace)
        return { created: false, sequence: updated }
      }

      const name = asRequiredString(args.name, 'name')
      const description = asOptionalString(args.description, 'description')?.trim()
      const steps = normalizeSequenceSteps(args.steps ?? [], workspace.collections)
      const created: SequenceDefinition = {
        id: randomUUID(),
        name,
        ...(description ? { description } : {}),
        steps
      }
      workspace.sequences.push(created)
      await saveWorkspace(workspace)
      return { created: true, sequence: created }
    }
  )

  server.registerTool(
    {
      name: 'delete_sequence',
      description: 'Delete a saved sequence by ID or name.',
      inputSchema: {
        type: 'object',
        properties: {
          sequence: {
            type: 'string',
            description: 'Sequence ID or name.'
          }
        },
        required: ['sequence'],
        additionalProperties: false
      },
      annotations: {
        title: 'Delete Sequence',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const ref = asRequiredString(args.sequence, 'sequence')
      const workspace = await store.load()
      const matched = findSequence(workspace.sequences, ref)
      if (!matched) {
        throw new Error(`Sequence "${ref}" was not found.`)
      }
      workspace.sequences = workspace.sequences.filter((entry) => entry.id !== matched.id)
      await saveWorkspace(workspace)
      return { deleted: true, sequenceId: matched.id, sequenceName: matched.name }
    }
  )

  server.registerTool(
    {
      name: 'import_collection',
      description:
        'Import a Postman v2.0/v2.1 collection, OpenAPI 3.x spec (JSON or YAML), Perseid collection JSON, or cURL commands into the Perseid workspace.',
      inputSchema: {
        type: 'object',
        properties: {
          content: {
            type: 'string',
            description: 'Inline Postman JSON, OpenAPI JSON/YAML, Perseid JSON, or cURL text to import.'
          },
          filePath: {
            type: 'string',
            description: 'Path to a local file to import (used if "content" is omitted).'
          },
          nameOverride: {
            type: 'string',
            description: 'Optional custom name for the imported collection.'
          },
          dryRun: {
            type: 'boolean',
            description: 'If true, parse and preview the import without saving to workspace.json (default: false).'
          }
        },
        additionalProperties: false
      },
      annotations: {
        title: 'Import Collection',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false
      }
    },
    async (args) => {
      const inlineContent = asOptionalString(args.content, 'content')
      const filePath = asOptionalString(args.filePath, 'filePath')
      if (!inlineContent && !filePath) {
        throw new Error('Provide either "content" or "filePath" to import.')
      }

      const rawText = inlineContent ?? (await fs.readFile(path.resolve(filePath!), 'utf8'))
      const workspace = await store.load()
      const imported = importCollectionContent(rawText, {
        defaultTimeoutMs: workspace.settings.requestTimeoutMs,
        nameOverride: asOptionalString(args.nameOverride, 'nameOverride')
      })

      const dryRun = asOptionalBoolean(args.dryRun, 'dryRun') ?? false
      if (!dryRun) {
        workspace.collections.push(...imported.collections)
        await saveWorkspace(workspace)
      }

      return {
        saved: !dryRun,
        format: imported.format,
        collectionCount: imported.collections.length,
        folderCount: imported.folderCount,
        requestCount: imported.requestCount,
        warnings: imported.warnings,
        collections: imported.collections.map((collection) => ({
          id: collection.id,
          name: collection.name,
          ...countCollectionTree(collection)
        }))
      }
    }
  )

  return server
}

export async function runMcpServer(
  options: PerseidMcpServerOptions,
  streams?: { input?: Readable; output?: Writable }
): Promise<number> {
  const server = createPerseidMcpServer(options)
  await server.connectStdio(streams?.input ?? process.stdin, streams?.output ?? process.stdout)
  return 0
}
