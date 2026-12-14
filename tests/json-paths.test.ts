import { describe, expect, it } from 'vitest'
import { buildJsAccessor, buildSetVariableScript, extractJsonPaths } from '../src/shared/json-paths'

describe('JSON path explorer and script generator', () => {
  it('extracts nested dot paths with suggested variable names and secret detection', () => {
    const payload = JSON.stringify({
      data: {
        jwt: 'eyJhbGciOiJIUzI1NiJ9.abc.def',
        orderId: 90421,
        items: [{ sku: 'SKU-1', qty: 2 }]
      }
    })

    const paths = extractJsonPaths(payload)
    const jwtEntry = paths.find((p) => p.path === 'data.jwt')
    const orderEntry = paths.find((p) => p.path === 'data.orderId')
    const skuEntry = paths.find((p) => p.path === 'data.items.0.sku')

    expect(jwtEntry).toMatchObject({
      suggestedVarName: 'jwt',
      suggestedSecret: true,
      type: 'string'
    })
    expect(orderEntry).toMatchObject({
      suggestedVarName: 'orderId',
      suggestedSecret: false,
      type: 'number',
      valuePreview: '90421'
    })
    expect(skuEntry).toMatchObject({
      suggestedVarName: 'sku',
      suggestedSecret: false
    })
  })

  it('builds safe JS accessors for identifiers, numeric indices, and hyphenated keys', () => {
    expect(buildJsAccessor('body', 'data.orderId')).toBe('body?.data?.orderId')
    expect(buildJsAccessor('body', 'data.items.0.sku')).toBe('body?.data?.items?.[0]?.sku')
    expect(buildJsAccessor('body', 'meta.x-request-id')).toBe('body?.meta?.["x-request-id"]')
  })

  it('generates secret and non-secret post-response scripts', () => {
    const orderScript = buildSetVariableScript('data.orderId')
    expect(orderScript).toContain('const value = body?.data?.orderId;')
    expect(orderScript).toContain('pm.environment.set("orderId", value);')

    const jwtScript = buildSetVariableScript('data.jwt')
    expect(jwtScript).toContain('const value = body?.data?.jwt;')
    expect(jwtScript).toContain('pm.environment.setSecret("jwt", value);')
  })

  it('returns empty list for non-JSON text', () => {
    expect(extractJsonPaths('<html>ok</html>')).toEqual([])
    expect(extractJsonPaths('')).toEqual([])
  })
})
