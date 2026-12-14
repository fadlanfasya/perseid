import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { executeHttpRequest, type RuntimeEnvironment } from '../src/main/http-engine'
import { executeSequence } from '../src/main/sequence-runner'
import { validateSaveWorkspaceInput, validateSequencePromptResponse } from '../src/main/workspace-validation'
import type { Collection, RequestDefinition } from '../src/shared/domain'
import type { SequenceDefinition, SequenceStep } from '../src/shared/testing'
import { createCollection, createRequest } from '../src/renderer/src/workspace-utils'

function emptyRuntime(variables: [string, string][] = []): RuntimeEnvironment {
  return {
    variables: new Map(variables),
    secretsById: new Map(),
    secretValues: [],
    historyLimit: 100
  }
}

function makeStep(requestId: string, changes: Partial<SequenceStep> = {}): SequenceStep {
  return {
    id: crypto.randomUUID(),
    requestId,
    assertions: [],
    extractions: [],
    ...changes
  }
}

function collectionWith(...requests: RequestDefinition[]): Collection[] {
  const collection = createCollection()
  collection.requests = requests
  return [collection]
}

describe('File upload and Base64 auto-conversion', () => {
  let tempDir: string
  let pdfPath: string
  let pngPath: string
  const pdfBytes = Buffer.from('%PDF-1.4\nhello-perseid-doc\n', 'utf8')
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'perseid-file-test-'))
    pdfPath = join(tempDir, 'invoice.pdf')
    pngPath = join(tempDir, 'ktp.png')
    await writeFile(pdfPath, pdfBytes)
    await writeFile(pngPath, pngBytes)
  })

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('uploads multipart file as binary with detected MIME type, raw Base64, or Data URL', async () => {
    let capturedForm: FormData | null = null
    const mockFetch: typeof fetch = async (_input, init) => {
      capturedForm = init?.body instanceof FormData ? init.body : null
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }

    const req = createRequest()
    req.method = 'POST'
    req.url = 'https://example.test/upload'
    req.body = {
      type: 'multipart',
      fields: [
        { type: 'file', id: 'f1', key: 'binaryDoc', filePath: pdfPath, encoding: 'file', enabled: true },
        { type: 'file', id: 'f2', key: 'rawBase64Doc', filePath: pdfPath, encoding: 'base64', enabled: true },
        { type: 'file', id: 'f3', key: 'dataUrlImg', filePath: pngPath, encoding: 'dataUrl', enabled: true }
      ]
    }

    const result = await executeHttpRequest(req, emptyRuntime(), undefined, mockFetch)
    expect(result.response.status).toBe(200)
    expect(capturedForm).not.toBeNull()

    const binaryEntry = capturedForm!.get('binaryDoc')
    expect(binaryEntry).toBeInstanceOf(File)
    const uploadedFile = binaryEntry as File
    expect(uploadedFile.name).toBe('invoice.pdf')
    expect(uploadedFile.type).toBe('application/pdf')
    expect(Buffer.from(await uploadedFile.arrayBuffer())).toEqual(pdfBytes)

    expect(capturedForm!.get('rawBase64Doc')).toBe(pdfBytes.toString('base64'))
    expect(capturedForm!.get('dataUrlImg')).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`)
  })

  it('auto-converts attached request.files to Base64/Data URL into JSON body fields, variables, and headers without mutating request', async () => {
    let capturedBody = ''
    let capturedHeaders: Record<string, string> = {}
    const mockFetch: typeof fetch = async (_input, init) => {
      capturedBody = typeof init?.body === 'string' ? init.body : ''
      capturedHeaders = Object.fromEntries(new Headers(init?.headers).entries())
      return new Response('{"saved":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }

    const req = createRequest()
    req.method = 'POST'
    req.url = 'https://example.test/documents'
    req.headers = [
      { id: 'h1', key: 'X-File-Name', value: '{{doc_name}}', enabled: true },
      { id: 'h2', key: 'X-File-Mime', value: '{{doc_mime}}', enabled: true }
    ]
    req.body = {
      type: 'raw',
      format: 'json',
      content: JSON.stringify({
        title: 'Monthly Invoice',
        preview: '{{img}}',
        document: {
          fileName: '{{doc_name}}'
        }
      })
    }
    req.files = [
      {
        id: 'b1',
        enabled: true,
        filePath: pdfPath,
        encoding: 'base64',
        variable: 'doc',
        bodyField: 'document.content'
      },
      {
        id: 'b2',
        enabled: true,
        filePath: pngPath,
        encoding: 'dataUrl',
        variable: 'img',
        bodyField: ''
      }
    ]

    const originalContent = req.body.content
    const result = await executeHttpRequest(req, emptyRuntime(), undefined, mockFetch)
    expect(result.response.status).toBe(200)

    const parsed = JSON.parse(capturedBody) as {
      title: string
      preview: string
      document: { fileName: string; content: string }
    }
    expect(parsed.title).toBe('Monthly Invoice')
    expect(parsed.document.fileName).toBe('invoice.pdf')
    expect(parsed.document.content).toBe(pdfBytes.toString('base64'))
    expect(parsed.preview).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`)
    expect(capturedHeaders['x-file-name']).toBe('invoice.pdf')
    expect(capturedHeaders['x-file-mime']).toBe('application/pdf')
    // Must not mutate original request definition
    expect(req.body.type === 'raw' && req.body.content).toBe(originalContent)
  })

  it('pauses sequence for a File modal prompt, converts to Base64 or Data URL, injects JSON bodyField, and shares file metadata to later steps', async () => {
    const receivedBodies: string[] = []
    const receivedHeaders: Record<string, string>[] = []
    const mockFetch: typeof fetch = async (_input, init) => {
      receivedBodies.push(typeof init?.body === 'string' ? init.body : '')
      receivedHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()))
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    }

    const uploadReq: RequestDefinition = {
      ...createRequest(),
      name: 'Upload KYC Base64',
      method: 'POST',
      url: 'https://example.test/kyc',
      body: {
        type: 'raw',
        format: 'json',
        content: JSON.stringify({ fileName: '{{kycDoc_name}}', mime: '{{kycDoc_mime}}' })
      },
      // Static binding should be cleanly overridden by the sequence prompt
      files: [
        {
          id: 'static-old',
          enabled: true,
          filePath: join(tempDir, 'does-not-exist.pdf'),
          encoding: 'base64',
          variable: 'kycDoc',
          bodyField: 'fileBase64'
        }
      ]
    }
    const followUpReq: RequestDefinition = {
      ...createRequest(),
      name: 'Verify file metadata',
      method: 'GET',
      url: 'https://example.test/verify',
      headers: [
        { id: 'h-name', key: 'X-Uploaded-Name', value: '{{kycDoc_name}}', enabled: true },
        { id: 'h-mime', key: 'X-Uploaded-Mime', value: '{{kycDoc_mime}}', enabled: true }
      ]
    }

    const promptId = 'prompt-file-kyc'
    const sequence: SequenceDefinition = {
      id: 'seq-file-base64',
      name: 'File Base64 Flow',
      steps: [
        makeStep(uploadReq.id, {
          prompts: [
            {
              id: promptId,
              inputType: 'file',
              label: 'Pilih File Dokumen',
              variable: 'kycDoc',
              bodyField: 'fileBase64',
              fileMode: 'base64',
              accept: '.pdf,.png'
            }
          ],
          assertions: [{ id: 'a1', source: 'status', operator: 'equals', expected: 200 }]
        }),
        makeStep(followUpReq.id, {
          assertions: [{ id: 'a2', source: 'status', operator: 'equals', expected: 200 }]
        })
      ]
    }

    const report = await executeSequence({
      runId: 'run-file-b64',
      sequence,
      collections: collectionWith(uploadReq, followUpReq),
      runtime: emptyRuntime(),
      fetchRequest: mockFetch,
      onPromptInput: async (promptReq) => ({
        runId: promptReq.runId,
        stepId: promptReq.stepId,
        cancelled: false,
        values: { [promptId]: pngPath },
        // Override mode at runtime inside the modal to dataUrl
        fileModes: { [promptId]: 'dataUrl' }
      })
    })

    expect(report.status).toBe('passed')
    expect(report.steps.map((s) => s.status)).toEqual(['passed', 'passed'])
    const sentJson = JSON.parse(receivedBodies[0]) as { fileName: string; mime: string; fileBase64: string }
    expect(sentJson.fileName).toBe('ktp.png')
    expect(sentJson.mime).toBe('image/png')
    expect(sentJson.fileBase64).toBe(`data:image/png;base64,${pngBytes.toString('base64')}`)
    expect(receivedHeaders[1]['x-uploaded-name']).toBe('ktp.png')
    expect(receivedHeaders[1]['x-uploaded-mime']).toBe('image/png')
  })

  it('supports sequence File modal prompt in binary multipart upload mode', async () => {
    let capturedForm: FormData | null = null
    const mockFetch: typeof fetch = async (_input, init) => {
      capturedForm = init?.body instanceof FormData ? init.body : null
      return new Response('{"uploaded":true}', { status: 201, headers: { 'Content-Type': 'application/json' } })
    }

    const multipartReq: RequestDefinition = {
      ...createRequest(),
      name: 'Upload Form File',
      method: 'POST',
      url: 'https://example.test/multipart',
      body: {
        type: 'multipart',
        fields: [
          { type: 'text', id: 't1', key: 'category', value: 'invoice', enabled: true },
          { type: 'file', id: 'f1', key: 'document', filePath: '', encoding: 'file', enabled: true }
        ]
      }
    }

    const promptId = 'prompt-file-multipart'
    const sequence: SequenceDefinition = {
      id: 'seq-file-multipart',
      name: 'Multipart File Flow',
      steps: [
        makeStep(multipartReq.id, {
          prompts: [
            {
              id: promptId,
              inputType: 'file',
              label: 'Upload Invoice PDF',
              variable: 'invoicePath',
              bodyField: 'document',
              fileMode: 'file'
            }
          ],
          assertions: [{ id: 'a1', source: 'status', operator: 'equals', expected: 201 }]
        })
      ]
    }

    const report = await executeSequence({
      runId: 'run-file-mp',
      sequence,
      collections: collectionWith(multipartReq),
      runtime: emptyRuntime(),
      fetchRequest: mockFetch,
      onPromptInput: async (promptReq) => ({
        runId: promptReq.runId,
        stepId: promptReq.stepId,
        cancelled: false,
        values: { [promptId]: pdfPath }
      })
    })

    expect(report.status).toBe('passed')
    expect(capturedForm).not.toBeNull()
    expect(capturedForm!.get('category')).toBe('invoice')
    const uploaded = capturedForm!.get('document') as File
    expect(uploaded).toBeInstanceOf(File)
    expect(uploaded.name).toBe('invoice.pdf')
    expect(uploaded.type).toBe('application/pdf')
    expect(Buffer.from(await uploaded.arrayBuffer())).toEqual(pdfBytes)
  })

  it('validates new file binding, multipart encoding, and file prompt fields in workspace & IPC validators', () => {
    const req: RequestDefinition = {
      ...createRequest(),
      method: 'POST',
      body: {
        type: 'multipart',
        fields: [{ type: 'file', id: 'f1', key: 'doc', filePath: '/tmp/a.pdf', encoding: 'dataUrl', enabled: true }]
      },
      files: [
        { id: 'b1', enabled: true, filePath: '/tmp/a.pdf', encoding: 'base64', variable: 'doc', bodyField: 'file' }
      ]
    }
    const collection = createCollection()
    collection.requests = [req]

    expect(() =>
      validateSaveWorkspaceInput({
        collections: [collection],
        environments: [],
        sequences: [
          {
            id: 's1',
            name: 'Upload',
            steps: [
              makeStep(req.id, {
                prompts: [
                  {
                    id: 'p1',
                    inputType: 'file',
                    label: 'Pick doc',
                    variable: 'doc',
                    bodyField: 'file',
                    fileMode: 'base64',
                    accept: '.pdf'
                  }
                ]
              })
            ]
          }
        ],
        settings: { activeEnvironmentId: null, requestTimeoutMs: 15000, historyLimit: 100, reportRetention: 50 },
        secretChanges: {}
      })
    ).not.toThrow()

    expect(() =>
      validateSequencePromptResponse({
        runId: 'r1',
        stepId: 'st1',
        cancelled: false,
        values: { p1: '/tmp/a.pdf' },
        fileModes: { p1: 'dataUrl' }
      })
    ).not.toThrow()

    expect(() =>
      validateSequencePromptResponse({
        runId: 'r1',
        stepId: 'st1',
        cancelled: false,
        values: { p1: '/tmp/a.pdf' },
        fileModes: { p1: 'invalid-mode' }
      })
    ).toThrow()
  })
})
