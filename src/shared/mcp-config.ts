import type { Environment } from './domain'

export type McpClientFormat = 'standard' | 'vscode' | 'claude-cli'

export interface McpConfigSnippetOptions {
  cliScriptPath: string
  workspacePath: string
  includeWorkspaceArg?: boolean
  environmentName?: string
  proxyUrl?: string
  allowInsecureTls?: boolean
  secretKeys?: string[]
  nodeCommand?: string
}

function normalizePathForJson(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(arg)) return arg
  return `"${arg.replace(/"/g, '\\"')}"`
}

export function collectSecretKeysForEnvironment(
  environments: Environment[],
  selectedEnvironmentIdOrName: string | null | undefined,
  activeEnvironmentId: string | null
): string[] {
  const target = selectedEnvironmentIdOrName
    ? environments.find(
        (env) =>
          env.id === selectedEnvironmentIdOrName ||
          env.name.toLowerCase() === selectedEnvironmentIdOrName.toLowerCase()
      )
    : environments.find((env) => env.id === activeEnvironmentId)

  if (!target) return []
  const keys = new Set<string>()
  for (const variable of target.variables) {
    const key = variable.key.trim()
    if (variable.secret && variable.enabled && key) {
      keys.add(key)
    }
  }
  return [...keys]
}

export function buildMcpArgs(options: McpConfigSnippetOptions): string[] {
  const args = [normalizePathForJson(options.cliScriptPath), 'mcp']
  if (options.includeWorkspaceArg !== false && options.workspacePath.trim()) {
    args.push('--workspace', normalizePathForJson(options.workspacePath))
  }
  if (options.environmentName?.trim()) {
    args.push('--env', options.environmentName.trim())
  }
  if (options.proxyUrl?.trim()) {
    args.push('--proxy', options.proxyUrl.trim())
  }
  if (options.allowInsecureTls) {
    args.push('--insecure')
  }
  return args
}

export function buildMcpEnvMap(secretKeys?: string[]): Record<string, string> | undefined {
  if (!secretKeys || secretKeys.length === 0) return undefined
  const env: Record<string, string> = {}
  for (const key of secretKeys) {
    const trimmed = key.trim()
    if (trimmed) {
      env[`PERSEID_VAR_${trimmed}`] = `<your-${trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '-')}>`
    }
  }
  return Object.keys(env).length > 0 ? env : undefined
}

export function buildMcpClientConfig(format: McpClientFormat, options: McpConfigSnippetOptions): string {
  const command = options.nodeCommand?.trim() || 'node'
  const args = buildMcpArgs(options)
  const env = buildMcpEnvMap(options.secretKeys)

  if (format === 'vscode') {
    const serverConfig: Record<string, unknown> = {
      type: 'stdio',
      command,
      args,
      ...(env ? { env } : {})
    }
    return JSON.stringify(
      {
        servers: {
          perseid: serverConfig
        }
      },
      null,
      2
    )
  }

  if (format === 'claude-cli') {
    const envFlags = env
      ? Object.entries(env).flatMap(([key, value]) => ['-e', shellQuote(`${key}=${value}`)])
      : []
    const parts = [
      'claude mcp add',
      ...envFlags,
      'perseid',
      '--',
      shellQuote(command),
      ...args.map(shellQuote)
    ]
    return parts.join(' ')
  }

  const serverConfig: Record<string, unknown> = {
    command,
    args,
    ...(env ? { env } : {})
  }
  return JSON.stringify(
    {
      mcpServers: {
        perseid: serverConfig
      }
    },
    null,
    2
  )
}
