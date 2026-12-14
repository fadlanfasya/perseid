import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import type { WorkspaceData } from '../shared/storage'
import { parseSequenceDataInput } from '../shared/data-table'
import { exportReportAsHtml, exportReportAsJunitXml, exportReportAsMarkdown } from '../shared/report-export'
import { CookieJar } from '../main/cookie-jar'
import { FOLDER_MANIFEST_FILENAME, readFolderWorkspace } from '../main/folder-workspace'
import { executeSequence } from '../main/sequence-runner'
import type { RuntimeEnvironment } from '../main/http-engine'
import { runMcpServer } from '../mcp/server'

export interface CliIo {
  stdout: (line: string) => void
  stderr: (line: string) => void
  fetchRequest?: typeof fetch
}

export interface ParsedCliArgs {
  command: 'run' | 'list' | 'mcp' | 'help'
  workspacePath?: string
  sequence?: string
  env?: string
  dataPath?: string
  junitPath?: string
  jsonPath?: string
  markdownPath?: string
  htmlPath?: string
  insecure: boolean
  proxyUrl?: string
  vars: Record<string, string>
}

export function defaultWorkspacePath(): string {
  const fromEnv = process.env.PERSEID_WORKSPACE?.trim()
  if (fromEnv) return fromEnv
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    return path.join(appData, 'perseid', 'workspace.json')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'perseid', 'workspace.json')
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(configHome, 'perseid', 'workspace.json')
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const args: ParsedCliArgs = {
    command: 'help',
    insecure: false,
    vars: {}
  }

  const tokens = [...argv]
  if (tokens.length === 0 || tokens[0] === '--help' || tokens[0] === '-h' || tokens[0] === 'help') {
    return args
  }

  const first = tokens.shift()!
  if (first === 'run' || first === 'list' || first === 'mcp') {
    args.command = first
  } else {
    throw new Error(`Unknown command "${first}". Use "perseid run", "perseid list", or "perseid mcp".`)
  }

  const nextValue = (flag: string): string => {
    const val = tokens.shift()
    if (val === undefined || val.startsWith('--')) {
      throw new Error(`Missing value for ${flag}.`)
    }
    return val
  }

  while (tokens.length > 0) {
    const token = tokens.shift()!
    if (token === '--help' || token === '-h') {
      args.command = 'help'
      return args
    }
    if (token === '--workspace' || token === '-w') {
      args.workspacePath = nextValue(token)
    } else if (token === '--sequence' || token === '-s') {
      args.sequence = nextValue(token)
    } else if (token === '--env' || token === '-e') {
      args.env = nextValue(token)
    } else if (token === '--data' || token === '-d') {
      args.dataPath = nextValue(token)
    } else if (token === '--junit') {
      args.junitPath = nextValue(token)
    } else if (token === '--json') {
      args.jsonPath = nextValue(token)
    } else if (token === '--markdown' || token === '--md') {
      args.markdownPath = nextValue(token)
    } else if (token === '--html') {
      args.htmlPath = nextValue(token)
    } else if (token === '--proxy') {
      args.proxyUrl = nextValue(token)
    } else if (token === '--insecure') {
      args.insecure = true
    } else if (token === '--var' || token === '-v') {
      const pair = nextValue(token)
      const eqIndex = pair.indexOf('=')
      if (eqIndex <= 0) {
        throw new Error(`Invalid --var "${pair}". Expected format key=value.`)
      }
      args.vars[pair.slice(0, eqIndex).trim()] = pair.slice(eqIndex + 1)
    } else if (!token.startsWith('-') && args.command === 'run' && !args.sequence) {
      args.sequence = token
    } else {
      throw new Error(`Unknown option "${token}".`)
    }
  }

  return args
}

const HELP_TEXT = [
  'Perseid Headless CLI & MCP Server',
  '',
  'Usage:',
  '  perseid run --sequence <name-or-id> [options]',
  '  perseid run "<sequence-name>" [options]',
  '  perseid list [--workspace <path>]',
  '  perseid mcp [--workspace <path>] [--env <name>] [--proxy <url>] [--insecure]',
  '',
  'Options:',
  '  -w, --workspace <path>   Path to workspace.json or a Git-native Perseid folder (or PERSEID_WORKSPACE)',
  '  -s, --sequence <name>    Sequence name or ID to execute',
  '  -e, --env <name>         Environment name or ID (defaults to active workspace environment)',
  '  -d, --data <file>        CSV or JSON dataset file for data-driven batch execution',
  '  -v, --var <key=value>    Override or supply environment variable/secret (repeatable)',
  '      --junit <file.xml>   Write JUnit XML test report',
  '      --json <file.json>   Write full JSON run report',
  '      --markdown <file.md> Write Markdown run report',
  '      --html <file.html>   Write standalone HTML run report',
  '      --proxy <url>        Route HTTP requests through a proxy URL',
  '      --insecure           Allow self-signed HTTPS certificates (dev/staging only)',
  '  -h, --help               Show this help'
].join('\n')

async function loadWorkspaceFile(filePath: string): Promise<WorkspaceData> {
  const stats = await fs.stat(filePath)
  if (stats.isDirectory()) {
    return readFolderWorkspace(filePath)
  }
  if (path.basename(filePath).toLowerCase() === FOLDER_MANIFEST_FILENAME) {
    return readFolderWorkspace(path.dirname(filePath))
  }
  const raw = await fs.readFile(filePath, 'utf8')
  const parsed = JSON.parse(raw) as WorkspaceData | { version?: number; data?: WorkspaceData }
  const data = (parsed && typeof parsed === 'object' && 'data' in parsed && parsed.data)
    ? parsed.data
    : (parsed as WorkspaceData)
  if (!data || !Array.isArray(data.collections) || !Array.isArray(data.sequences)) {
    throw new Error(`File "${filePath}" does not look like a valid Perseid workspace.json.`)
  }
  return data
}

export async function runCli(
  argv: string[],
  io: CliIo = { stdout: (line) => console.log(line), stderr: (line) => console.error(line) }
): Promise<number> {
  let parsed: ParsedCliArgs
  try {
    parsed = parseCliArgs(argv)
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (parsed.command === 'help') {
    io.stdout(HELP_TEXT)
    return 0
  }

  const workspacePath = path.resolve(parsed.workspacePath ?? defaultWorkspacePath())

  if (parsed.command === 'mcp') {
    return runMcpServer({
      workspacePath,
      defaultEnvironment: parsed.env,
      allowInsecureTls: parsed.insecure ? true : undefined,
      proxyUrl: parsed.proxyUrl,
      fetchRequest: io.fetchRequest
    })
  }

  let workspace: WorkspaceData
  try {
    workspace = await loadWorkspaceFile(workspacePath)
  } catch (error) {
    io.stderr(`Failed to load workspace at ${workspacePath}: ${error instanceof Error ? error.message : String(error)}`)
    return 2
  }

  if (parsed.command === 'list') {
    io.stdout(`Workspace: ${workspacePath}`)
    io.stdout('')
    io.stdout(`Sequences (${workspace.sequences.length}):`)
    for (const seq of workspace.sequences) {
      io.stdout(`  - ${seq.name} (${seq.id}) · ${seq.steps.length} step(s)`)
    }
    io.stdout('')
    io.stdout(`Environments (${workspace.environments.length}):`)
    for (const env of workspace.environments) {
      const active = env.id === workspace.settings.activeEnvironmentId ? ' [active]' : ''
      io.stdout(`  - ${env.name} (${env.id})${active}`)
    }
    return 0
  }

  if (!parsed.sequence) {
    io.stderr('Error: --sequence <name-or-id> is required for "perseid run".')
    return 2
  }

  const needle = parsed.sequence.trim().toLowerCase()
  const sequence = workspace.sequences.find(
    (entry) => entry.id === parsed.sequence || entry.name.toLowerCase() === needle
  )
  if (!sequence) {
    io.stderr(`Error: Sequence "${parsed.sequence}" was not found in ${workspacePath}.`)
    return 2
  }

  const envNeedle = parsed.env?.trim().toLowerCase()
  const environment = envNeedle
    ? workspace.environments.find((entry) => entry.id === parsed.env || entry.name.toLowerCase() === envNeedle)
    : workspace.environments.find((entry) => entry.id === workspace.settings.activeEnvironmentId)

  if (parsed.env && !environment) {
    io.stderr(`Error: Environment "${parsed.env}" was not found in ${workspacePath}.`)
    return 2
  }

  const variables = new Map<string, string>()
  const secretsById = new Map<string, string>()
  const secretValues: string[] = []

  if (environment) {
    for (const variable of environment.variables) {
      if (!variable.enabled || !variable.key.trim()) continue
      if (variable.secret) {
        // In headless CI, supply secret values via --var KEY=VALUE or env PERSEID_VAR_KEY
        const override = parsed.vars[variable.key] ?? process.env[`PERSEID_VAR_${variable.key}`]
        if (override !== undefined) {
          variables.set(variable.key, override)
          secretsById.set(variable.id, override)
          if (override) secretValues.push(override)
        }
      } else {
        variables.set(variable.key, variable.value)
      }
    }
  }

  for (const [key, value] of Object.entries(parsed.vars)) {
    variables.set(key, value)
  }

  let dataRows: Array<Record<string, string>> | undefined
  if (parsed.dataPath) {
    try {
      const dataText = await fs.readFile(path.resolve(parsed.dataPath), 'utf8')
      dataRows = parseSequenceDataInput(dataText).rows
    } catch (error) {
      io.stderr(`Error reading --data file: ${error instanceof Error ? error.message : String(error)}`)
      return 2
    }
  }

  const runtime: RuntimeEnvironment = {
    variables,
    secretsById,
    secretValues,
    historyLimit: 0,
    cookieJar: workspace.settings.enableCookieJar === false ? undefined : new CookieJar(),
    allowInsecureTls: parsed.insecure || workspace.settings.allowInsecureTls === true,
    proxyUrl: parsed.proxyUrl ?? (workspace.settings.proxyUrl?.trim() || undefined)
  }

  io.stdout(`Running sequence "${sequence.name}"${environment ? ` (env: ${environment.name})` : ''}${dataRows ? ` · ${dataRows.length} data row(s)` : ''}…`)

  const report = await executeSequence({
    runId: crypto.randomUUID(),
    sequence,
    collections: workspace.collections,
    runtime,
    dataRows,
    fetchRequest: io.fetchRequest,
    onStepProgress: (progress) => {
      if (progress.phase === 'passed' || progress.phase === 'failed' || progress.phase === 'skipped') {
        const iter = progress.iterationIndex !== undefined ? `[Row ${progress.iterationIndex + 1}/${progress.totalIterations ?? '?'}] ` : ''
        const statusTag = progress.phase.toUpperCase().padEnd(7)
        const http = progress.httpStatus !== undefined ? ` HTTP ${progress.httpStatus}` : ''
        const time = progress.durationMs !== undefined ? ` (${Math.round(progress.durationMs)} ms)` : ''
        const attempts = progress.attempt && progress.attempt > 1 ? ` [${progress.attempt} attempts]` : ''
        io.stdout(`  ${statusTag} ${iter}Step ${progress.stepIndex + 1}/${progress.totalSteps}${http}${time}${attempts}`)
      }
    }
  })

  const passedSteps = report.steps.filter((s) => s.status === 'passed').length
  io.stdout('')
  io.stdout(`Result: ${report.status.toUpperCase()} — ${passedSteps}/${report.steps.length} steps passed in ${Math.round(report.durationMs)} ms`)

  if (report.error) {
    io.stderr(`Run error: ${report.error}`)
  }

  for (const step of report.steps) {
    if (step.status === 'failed') {
      const failedAssertion = step.assertions.find((a) => !a.passed)
      const detail = step.error ?? failedAssertion?.message ?? 'Step failed'
      const iter = step.iterationIndex !== undefined ? `[Row ${step.iterationIndex + 1}] ` : ''
      io.stderr(`  FAIL ${iter}${step.requestName}: ${detail}`)
    }
  }

  if (parsed.junitPath) {
    const outPath = path.resolve(parsed.junitPath)
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(outPath, exportReportAsJunitXml(report), 'utf8')
    io.stdout(`JUnit XML written to ${outPath}`)
  }

  if (parsed.jsonPath) {
    const outPath = path.resolve(parsed.jsonPath)
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(outPath, JSON.stringify(report, null, 2), 'utf8')
    io.stdout(`JSON report written to ${outPath}`)
  }

  if (parsed.markdownPath) {
    const outPath = path.resolve(parsed.markdownPath)
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(outPath, exportReportAsMarkdown(report), 'utf8')
    io.stdout(`Markdown report written to ${outPath}`)
  }

  if (parsed.htmlPath) {
    const outPath = path.resolve(parsed.htmlPath)
    await fs.mkdir(path.dirname(outPath), { recursive: true })
    await fs.writeFile(outPath, exportReportAsHtml(report), 'utf8')
    io.stdout(`HTML report written to ${outPath}`)
  }

  return report.status === 'passed' ? 0 : 1
}
