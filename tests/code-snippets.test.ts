import { describe, expect, it } from 'vitest'
import { generateCodeSnippet, SNIPPET_LANGUAGES } from '../src/shared/code-snippets'
import type { Environment, RequestDefinition } from '../src/shared/domain'

const sampleEnv: Environment = {
  id: 'env-1',
  name: 'Local',
  variables: [
    { id: 'v-base', key: 'baseUrl', value: 'https://api.perseid.test', enabled: true, secret: false },
    { id: 'v-jwt', key: 'jwt', value: 'SUPER_SECRET_DO_NOT_LEAK', enabled: true, secret: true, hasValue: true }
  ]
}

const sampleRequest: RequestDefinition = {
  id: 'req-1',
  name: 'Create User',
  method: 'POST',
  url: '{{baseUrl}}/v1/users',
  query: [
    { id: 'q-1', key: 'notify', value: 'true', enabled: true },
    { id: 'q-2', key: 'disabledParam', value: 'skip', enabled: false }
  ],
  headers: [
    { id: 'h-1', key: 'X-App', value: 'perseid', enabled: true }
  ],
  auth: { type: 'bearer', tokenSecretId: 'v-jwt' },
  body: {
    type: 'raw',
    format: 'json',
    content: '{"name":"Ada","role":"admin"}'
  },
  timeoutMs: 15_000
}

describe('code snippet generator', () => {
  it('generates valid snippets for every supported language without leaking secret values', () => {
    for (const lang of SNIPPET_LANGUAGES) {
      const result = generateCodeSnippet(sampleRequest, lang.id, {
        environment: sampleEnv,
        resolveVariables: true
      })

      if (lang.id === 'http') {
        expect(result.code).toContain('POST /v1/users?notify=true HTTP/1.1')
        expect(result.code).toContain('Host: api.perseid.test')
      } else {
        expect(result.code).toContain('https://api.perseid.test/v1/users?notify=true')
      }
      expect(result.code).not.toContain('disabledParam')
      expect(result.code).toContain('X-App')
      expect(result.code).toContain('Bearer {{jwt}}')
      expect(result.code).not.toContain('SUPER_SECRET_DO_NOT_LEAK')
      expect(result.notes.length).toBeGreaterThan(0)
    }
  })

  it('preserves {{variables}} when resolveVariables is false', () => {
    const result = generateCodeSnippet(sampleRequest, 'curl', {
      environment: sampleEnv,
      resolveVariables: false
    })
    expect(result.code).toContain("'{{baseUrl}}/v1/users?notify=true'")
    expect(result.code).toContain("-H 'Authorization: Bearer {{jwt}}'")
    expect(result.code).toContain("--data-raw '{\"name\":\"Ada\",\"role\":\"admin\"}'")
  })

  it('renders urlencoded and multipart bodies across fetch, python, and go', () => {
    const formReq: RequestDefinition = {
      ...sampleRequest,
      auth: { type: 'none' },
      body: {
        type: 'urlencoded',
        fields: [{ id: 'f-1', key: 'grant_type', value: 'client_credentials', enabled: true }]
      }
    }

    expect(generateCodeSnippet(formReq, 'fetch').code).toContain('new URLSearchParams()')
    expect(generateCodeSnippet(formReq, 'python').code).toContain('"grant_type": "client_credentials"')
    expect(generateCodeSnippet(formReq, 'go').code).toContain('url.Values{}')

    const multipartReq: RequestDefinition = {
      ...sampleRequest,
      auth: { type: 'none' },
      body: {
        type: 'multipart',
        fields: [
          { type: 'text', id: 'm-1', key: 'label', value: 'logo', enabled: true },
          { type: 'file', id: 'm-2', key: 'file', filePath: 'D:/logo.svg', enabled: true }
        ]
      }
    }

    expect(generateCodeSnippet(multipartReq, 'curl').code).toContain("-F 'file=@D:/logo.svg'")
    expect(generateCodeSnippet(multipartReq, 'axios').code).toContain('new FormData()')
    expect(generateCodeSnippet(multipartReq, 'python').code).toContain('open("D:/logo.svg", "rb")')
  })
})
