import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import type { RequestDefinition } from '../shared/domain'

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
}

export interface EncodedFileData {
  value: string
  fileName: string
  mimeType: string
  sizeBytes: number
}

export interface BodyFieldOverride {
  field: string
  value: string
  kind?: 'text' | 'file'
}

export function detectMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase()
  return MIME_TYPES[ext] ?? 'application/octet-stream'
}

export async function readFileEncoded(
  filePath: string,
  format: 'base64' | 'dataUrl'
): Promise<EncodedFileData> {
  const bytes = await readFile(filePath)
  const fileName = basename(filePath)
  const mimeType = detectMimeType(filePath)
  const rawBase64 = Buffer.from(bytes).toString('base64')
  const value = format === 'dataUrl' ? `data:${mimeType};base64,${rawBase64}` : rawBase64
  return {
    value,
    fileName,
    mimeType,
    sizeBytes: bytes.byteLength
  }
}

export function formatBase64Preview(value: string, maxChars = 96): string {
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}…`
}

function setJsonPath(root: Record<string, unknown>, path: string, value: string): void {
  const parts = path.split('.').map((part) => part.trim()).filter(Boolean)
  if (parts.length === 0) return
  let current: Record<string, unknown> = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]
    const next = current[part]
    if (typeof next !== 'object' || next === null || Array.isArray(next)) {
      current[part] = {}
    }
    current = current[part] as Record<string, unknown>
  }
  current[parts[parts.length - 1]] = value
}

export function applyBodyFieldOverrides(
  request: RequestDefinition,
  overrides: BodyFieldOverride[]
): RequestDefinition {
  if (overrides.length === 0) return request

  if (request.body.type === 'raw' && request.body.format === 'json') {
    const rawText = request.body.content.trim()
    let parsed: unknown = {}
    if (rawText) {
      try {
        parsed = JSON.parse(rawText)
      } catch {
        return request
      }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return request
    }
    const clone = structuredClone(parsed) as Record<string, unknown>
    for (const override of overrides) {
      setJsonPath(clone, override.field, override.value)
    }
    return {
      ...request,
      body: {
        ...request.body,
        content: JSON.stringify(clone, null, 2)
      }
    }
  }

  if (request.body.type === 'urlencoded') {
    const fields = request.body.fields.map((field) => ({ ...field }))
    for (const override of overrides) {
      const existing = fields.find((entry) => entry.enabled && entry.key === override.field)
      if (existing) {
        existing.value = override.value
      } else {
        fields.push({ id: `override-${override.field}`, key: override.field, value: override.value, enabled: true })
      }
    }
    return { ...request, body: { type: 'urlencoded', fields } }
  }

  if (request.body.type === 'multipart') {
    const fields = request.body.fields.map((field) => ({ ...field }))
    for (const override of overrides) {
      const existingIndex = fields.findIndex((entry) => entry.enabled && entry.key === override.field)
      if (override.kind === 'file') {
        const nextField = {
          type: 'file' as const,
          id: existingIndex >= 0 ? fields[existingIndex].id : `override-${override.field}`,
          key: override.field,
          filePath: override.value,
          encoding: 'file' as const,
          enabled: true
        }
        if (existingIndex >= 0) fields[existingIndex] = nextField
        else fields.push(nextField)
      } else {
        const nextField = {
          type: 'text' as const,
          id: existingIndex >= 0 ? fields[existingIndex].id : `override-${override.field}`,
          key: override.field,
          value: override.value,
          enabled: true
        }
        if (existingIndex >= 0) fields[existingIndex] = nextField
        else fields.push(nextField)
      }
    }
    return { ...request, body: { type: 'multipart', fields } }
  }

  if (request.body.type === 'none' && request.method !== 'GET' && request.method !== 'HEAD') {
    const hasFileOverride = overrides.some((entry) => entry.kind === 'file')
    if (hasFileOverride) {
      const fields = overrides.map((override) =>
        override.kind === 'file'
          ? {
              type: 'file' as const,
              id: `override-${override.field}`,
              key: override.field,
              filePath: override.value,
              encoding: 'file' as const,
              enabled: true
            }
          : {
              type: 'text' as const,
              id: `override-${override.field}`,
              key: override.field,
              value: override.value,
              enabled: true
            }
      )
      return {
        ...request,
        body: {
          type: 'multipart',
          fields
        }
      }
    }
    const bodyObj: Record<string, unknown> = {}
    for (const override of overrides) {
      setJsonPath(bodyObj, override.field, override.value)
    }
    return {
      ...request,
      body: {
        type: 'raw',
        format: 'json',
        content: JSON.stringify(bodyObj, null, 2)
      }
    }
  }

  return request
}
