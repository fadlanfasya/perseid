import type { Collection } from './domain'
import { importOpenApiDocument, parseStructuredText } from './collection-import'

export interface OpenApiDocument {
  openapi: string
  info: { title: string; version: string; description?: string }
  servers?: { url: string; description?: string; variables?: Record<string, { default: string }> }[]
  paths: Record<string, OpenApiPath>
  components?: { schemas?: Record<string, unknown>; parameters?: Record<string, unknown>; responses?: Record<string, unknown>; securitySchemes?: Record<string, unknown> }
}

export interface OpenApiPath {
  get?: OpenApiOperation
  post?: OpenApiOperation
  put?: OpenApiOperation
  patch?: OpenApiOperation
  delete?: OpenApiOperation
  options?: OpenApiOperation
  head?: OpenApiOperation
  parameters?: OpenApiParameter[]
}

export interface OpenApiOperation {
  operationId?: string
  summary?: string
  description?: string
  tags?: string[]
  parameters?: OpenApiParameter[]
  requestBody?: OpenApiRequestBody
  responses?: Record<string, OpenApiResponse>
  security?: OpenApiSecurity[]
}

export interface OpenApiParameter {
  name: string
  in: 'query' | 'header' | 'path' | 'cookie'
  required?: boolean
  schema?: { type?: string; format?: string; [key: string]: unknown }
  default?: unknown
  example?: unknown
  description?: string
}

export interface OpenApiRequestBody {
  description?: string
  content: Record<string, OpenApiMediaType>
}

export interface OpenApiMediaType {
  schema?: OpenApiSchema
  example?: unknown
  examples?: Record<string, unknown>
}

export interface OpenApiSchema {
  type?: string | string[]
  format?: string
  items?: OpenApiSchema
  properties?: Record<string, OpenApiSchema>
  [key: string]: unknown
}

export interface OpenApiResponse {
  description: string
  content?: Record<string, OpenApiMediaType>
}

export interface OpenApiSecurity {
  type?: 'apiKey' | 'http' | 'oauth2' | 'openIdConnect'
  [key: string]: unknown
}

export function parseOpenApi(text: string): OpenApiDocument {
  const parsed = parseStructuredText(text)
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>).openapi !== 'string' ||
    typeof (parsed as Record<string, unknown>).info !== 'object' ||
    (parsed as Record<string, unknown>).info === null ||
    typeof (parsed as Record<string, unknown>).paths !== 'object' ||
    (parsed as Record<string, unknown>).paths === null
  ) {
    throw new Error('Invalid OpenAPI document: missing openapi, info, or paths')
  }
  return parsed as OpenApiDocument
}

export function stringifyOpenApi(doc: OpenApiDocument): string {
  return JSON.stringify(doc, null, 2)
}

export function openApiToCollection(doc: OpenApiDocument): Collection {
  const result = importOpenApiDocument(doc as unknown as Record<string, unknown>)
  return result.collections[0]
}
