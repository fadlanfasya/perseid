import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startTestServer, type TestApi } from './support/test-server'

interface User {
  id: string
  name: string
  email: string
}

describe('local fixture API', () => {
  let api: TestApi

  beforeAll(async () => {
    api = await startTestServer()
  })

  afterAll(async () => {
    await api.close()
  })

  it('reports its health', async () => {
    const response = await fetch(`${api.baseUrl}/api/health`)
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ status: 'ok' })
  })

  it('lists the initial users', async () => {
    const response = await fetch(`${api.baseUrl}/api/users`)
    const users = await response.json() as User[]
    expect(response.status).toBe(200)
    expect(users).toHaveLength(2)
    expect(users[0].name).toBe('Ada Lovelace')
  })

  it('supports a chained create-and-read workflow', async () => {
    const createResponse = await fetch(`${api.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Katherine Johnson', email: 'katherine@example.test' })
    })
    const created = await createResponse.json() as User
    expect(createResponse.status).toBe(201)

    const readResponse = await fetch(`${api.baseUrl}/api/users/${created.id}`)
    await expect(readResponse.json()).resolves.toEqual(created)
  })

  it('validates new users and returns missing-resource errors', async () => {
    const invalidResponse = await fetch(`${api.baseUrl}/api/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Missing email' })
    })
    expect(invalidResponse.status).toBe(400)

    const missingResponse = await fetch(`${api.baseUrl}/api/users/usr_missing`)
    expect(missingResponse.status).toBe(404)
  })
})
