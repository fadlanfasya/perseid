import { Readable, Writable } from 'node:stream'

export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
] as const

export const DEFAULT_PROTOCOL_VERSION = '2025-03-26'

export type JsonRpcId = string | number | null

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: JsonRpcId
  method: string
  params?: unknown
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  result: unknown
}

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0'
  id: JsonRpcId
  error: JsonRpcErrorObject
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse

export const JSON_RPC_ERRORS = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603
} as const

export interface McpToolAnnotations {
  title?: string
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: McpToolAnnotations
}

export interface McpTextContent {
  type: 'text'
  text: string
}

export interface McpToolResult {
  content: McpTextContent[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export type McpToolHandler = (args: Record<string, unknown>) => Promise<unknown> | unknown

export interface McpResourceDefinition {
  uri: string
  name: string
  description: string
  mimeType: string
}

export type McpResourceReader = () => Promise<string> | string

export interface McpServerInfo {
  name: string
  version: string
}

export interface McpServerOptions {
  serverInfo: McpServerInfo
  instructions?: string
}

interface RegisteredTool {
  definition: McpToolDefinition
  handler: McpToolHandler
}

interface RegisteredResource {
  definition: McpResourceDefinition
  reader: McpResourceReader
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string' || typeof value === 'number'
}

export function formatToolSuccess(payload: unknown): McpToolResult {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  if (isRecord(payload)) {
    return {
      content: [{ type: 'text', text }],
      structuredContent: payload
    }
  }
  return {
    content: [{ type: 'text', text }]
  }
}

export function formatToolError(message: string): McpToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true
  }
}

export class McpServer {
  private readonly tools = new Map<string, RegisteredTool>()
  private readonly resources = new Map<string, RegisteredResource>()

  constructor(private readonly options: McpServerOptions) {}

  registerTool(definition: McpToolDefinition, handler: McpToolHandler): this {
    this.tools.set(definition.name, { definition, handler })
    return this
  }

  registerResource(definition: McpResourceDefinition, reader: McpResourceReader): this {
    this.resources.set(definition.uri, { definition, reader })
    return this
  }

  listTools(): McpToolDefinition[] {
    return [...this.tools.values()].map((entry) => entry.definition)
  }

  listResources(): McpResourceDefinition[] {
    return [...this.resources.values()].map((entry) => entry.definition)
  }

  async handleRawLine(line: string): Promise<string | null> {
    const trimmed = line.trim()
    if (!trimmed) return null

    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return JSON.stringify(this.errorResponse(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error: invalid JSON.'))
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        return JSON.stringify(this.errorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: empty batch.'))
      }
      const responses: JsonRpcResponse[] = []
      for (const item of parsed) {
        const res = await this.handleMessage(item)
        if (res) responses.push(res)
      }
      return responses.length > 0 ? JSON.stringify(responses) : null
    }

    const response = await this.handleMessage(parsed)
    return response ? JSON.stringify(response) : null
  }

  async handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      const id = isRecord(message) && isJsonRpcId(message.id) ? message.id : null
      return this.errorResponse(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: expected JSON-RPC 2.0 object with string method.')
    }

    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined
    const id: JsonRpcId = hasId && isJsonRpcId(message.id) ? message.id : null

    if (hasId && !isJsonRpcId(message.id)) {
      return this.errorResponse(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: id must be a string, number, or null.')
    }

    const method = message.method
    const params = message.params

    // Notifications (no id) never receive a JSON-RPC response.
    if (!hasId) {
      return null
    }

    try {
      switch (method) {
        case 'initialize':
          return this.successResponse(id, this.handleInitialize(params))
        case 'ping':
          return this.successResponse(id, {})
        case 'tools/list':
          return this.successResponse(id, { tools: this.listTools() })
        case 'tools/call':
          return this.successResponse(id, await this.handleToolCall(params))
        case 'resources/list':
          return this.successResponse(id, { resources: this.listResources() })
        case 'resources/read':
          return this.successResponse(id, await this.handleResourceRead(params))
        case 'prompts/list':
          return this.successResponse(id, { prompts: [] })
        default:
          return this.errorResponse(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`)
      }
    } catch (error) {
      if (error instanceof JsonRpcError) {
        return this.errorResponse(id, error.code, error.message, error.data)
      }
      const detail = error instanceof Error ? error.message : String(error)
      return this.errorResponse(id, JSON_RPC_ERRORS.INTERNAL_ERROR, detail)
    }
  }

  connectStdio(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let buffer = ''
      let queue: Promise<void> = Promise.resolve()
      let ended = false
      let settled = false

      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve()
      }

      const processLine = (line: string) => {
        queue = queue
          .then(async () => {
            const reply = await this.handleRawLine(line)
            if (reply !== null) {
              output.write(`${reply}\n`)
            }
          })
          .catch((error) => {
            const detail = error instanceof Error ? error.message : String(error)
            output.write(
              `${JSON.stringify(this.errorResponse(null, JSON_RPC_ERRORS.INTERNAL_ERROR, detail))}\n`
            )
          })
      }

      input.setEncoding('utf8')

      input.on('data', (chunk: string) => {
        buffer += chunk
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, '')
          buffer = buffer.slice(newlineIndex + 1)
          processLine(line)
          newlineIndex = buffer.indexOf('\n')
        }
      })

      input.on('end', () => {
        if (ended) return
        ended = true
        if (buffer.trim()) {
          processLine(buffer.replace(/\r$/, ''))
          buffer = ''
        }
        void queue.then(() => finish())
      })

      input.on('error', (error) => {
        finish(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }

  private handleInitialize(params: unknown): Record<string, unknown> {
    const requestedVersion =
      isRecord(params) && typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : undefined
    const protocolVersion =
      requestedVersion && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION

    const capabilities: Record<string, unknown> = {
      tools: {}
    }
    if (this.resources.size > 0) {
      capabilities.resources = {}
    }

    return {
      protocolVersion,
      capabilities,
      serverInfo: this.options.serverInfo,
      ...(this.options.instructions ? { instructions: this.options.instructions } : {})
    }
  }

  private async handleToolCall(params: unknown): Promise<McpToolResult> {
    if (!isRecord(params) || typeof params.name !== 'string' || !params.name.trim()) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'tools/call requires a non-empty string "name".')
    }

    const tool = this.tools.get(params.name)
    if (!tool) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool: "${params.name}".`)
    }

    const args = params.arguments === undefined ? {} : params.arguments
    if (!isRecord(args)) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'Tool "arguments" must be a JSON object.')
    }

    try {
      const result = await tool.handler(args)
      if (isMcpToolResult(result)) {
        return result
      }
      return formatToolSuccess(result)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return formatToolError(message)
    }
  }

  private async handleResourceRead(params: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(params) || typeof params.uri !== 'string' || !params.uri.trim()) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, 'resources/read requires a string "uri".')
    }
    const resource = this.resources.get(params.uri)
    if (!resource) {
      throw new JsonRpcError(JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown resource URI: "${params.uri}".`)
    }
    const text = await resource.reader()
    return {
      contents: [
        {
          uri: resource.definition.uri,
          mimeType: resource.definition.mimeType,
          text
        }
      ]
    }
  }

  private successResponse(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
    return { jsonrpc: '2.0', id, result }
  }

  private errorResponse(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcErrorResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message }
    }
  }
}

export class JsonRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown
  ) {
    super(message)
    this.name = 'JsonRpcError'
  }
}

function isMcpToolResult(value: unknown): value is McpToolResult {
  return (
    isRecord(value) &&
    Array.isArray(value.content) &&
    value.content.every((entry) => isRecord(entry) && entry.type === 'text' && typeof entry.text === 'string')
  )
}
