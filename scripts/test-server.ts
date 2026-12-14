import { startTestServer } from '../tests/support/test-server'

async function main(): Promise<void> {
  const port = Number.parseInt(process.env.PORT ?? '8787', 10)
  const api = await startTestServer(port)
  console.log(`Forger test API listening at ${api.baseUrl}`)

  const shutdown = () => {
    void api.close().then(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

void main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
