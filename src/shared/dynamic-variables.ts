export interface DynamicVariableDefinition {
  name: string
  description: string
  example: string
  resolve: (args?: string[]) => string
}

const FIRST_NAMES = ['Ada', 'Budi', 'Citra', 'Dian', 'Eka', 'Farah', 'Gita', 'Hadi', 'Indra', 'Maya', 'Nadia', 'Raka']
const LAST_NAMES = ['Lovelace', 'Santoso', 'Pratama', 'Wijaya', 'Kusuma', 'Saputra', 'Hartono', 'Nugroho', 'Lestari', 'Setiawan']
const ALPHA_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const HEX_CHARS = '0123456789abcdef'

function randomIndex(maxExclusive: number): number {
  return Math.floor(Math.random() * maxExclusive)
}

function randomChars(alphabet: string, length: number): string {
  const safeLen = Math.max(1, Math.min(128, length))
  let out = ''
  for (let i = 0; i < safeLen; i += 1) {
    out += alphabet[randomIndex(alphabet.length)]
  }
  return out
}

function generateUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = randomIndex(16)
    const v = c === 'x' ? r : (r & 0x3) | 0x8
    return v.toString(16)
  })
}

function parseIntRange(args?: string[]): [number, number] {
  if (!args || args.length === 0) return [0, 9999]
  if (args.length === 1) {
    const max = Number(args[0])
    if (Number.isFinite(max) && max >= 0) return [0, Math.floor(max)]
    return [0, 9999]
  }
  const min = Number(args[0])
  const max = Number(args[1])
  if (Number.isFinite(min) && Number.isFinite(max)) {
    const lo = Math.floor(Math.min(min, max))
    const hi = Math.floor(Math.max(min, max))
    return [lo, hi]
  }
  return [0, 9999]
}

export const DYNAMIC_VARIABLES: DynamicVariableDefinition[] = [
  {
    name: '$uuid',
    description: 'Random RFC 4122 UUID v4',
    example: '550e8400-e29b-41d4-a716-446655440000',
    resolve: () => generateUuid()
  },
  {
    name: '$timestamp',
    description: 'Current Unix timestamp in seconds',
    example: '1733630000',
    resolve: () => String(Math.floor(Date.now() / 1000))
  },
  {
    name: '$timestampMs',
    description: 'Current Unix timestamp in milliseconds',
    example: '1733630000123',
    resolve: () => String(Date.now())
  },
  {
    name: '$isoDate',
    description: 'Current UTC date/time in ISO-8601 format',
    example: '2026-12-08T04:30:00.000Z',
    resolve: () => new Date().toISOString()
  },
  {
    name: '$date',
    description: 'Current UTC date (YYYY-MM-DD)',
    example: '2026-12-08',
    resolve: () => new Date().toISOString().slice(0, 10)
  },
  {
    name: '$randomInt',
    description: 'Random integer (0–9999, or $randomInt(min,max))',
    example: '4821',
    resolve: (args) => {
      const [lo, hi] = parseIntRange(args)
      return String(lo + Math.floor(Math.random() * (hi - lo + 1)))
    }
  },
  {
    name: '$randomEmail',
    description: 'Unique random test email address',
    example: 'user.a8f3k2@example.test',
    resolve: () => `user.${randomChars('abcdefghijklmnopqrstuvwxyz0123456789', 6)}@example.test`
  },
  {
    name: '$randomName',
    description: 'Random full name',
    example: 'Citra Pratama',
    resolve: () => `${FIRST_NAMES[randomIndex(FIRST_NAMES.length)]} ${LAST_NAMES[randomIndex(LAST_NAMES.length)]}`
  },
  {
    name: '$randomFirstName',
    description: 'Random first name',
    example: 'Citra',
    resolve: () => FIRST_NAMES[randomIndex(FIRST_NAMES.length)]
  },
  {
    name: '$randomLastName',
    description: 'Random last name',
    example: 'Pratama',
    resolve: () => LAST_NAMES[randomIndex(LAST_NAMES.length)]
  },
  {
    name: '$randomPhone',
    description: 'Random Indonesian mobile number (+628…)',
    example: '+6281234567890',
    resolve: () => `+628${randomChars('0123456789', 10)}`
  },
  {
    name: '$randomAlpha',
    description: 'Random alphanumeric string (default 8, or $randomAlpha(len))',
    example: 'aB3x9K2p',
    resolve: (args) => {
      const len = args?.[0] ? Number(args[0]) : 8
      return randomChars(ALPHA_CHARS, Number.isFinite(len) ? Math.floor(len) : 8)
    }
  },
  {
    name: '$randomHex',
    description: 'Random lowercase hex string (default 8, or $randomHex(len))',
    example: '9f4c2a1b',
    resolve: (args) => {
      const len = args?.[0] ? Number(args[0]) : 8
      return randomChars(HEX_CHARS, Number.isFinite(len) ? Math.floor(len) : 8)
    }
  },
  {
    name: '$randomBool',
    description: 'Random boolean ("true" or "false")',
    example: 'true',
    resolve: () => (Math.random() < 0.5 ? 'true' : 'false')
  }
]

const DYNAMIC_MAP = new Map<string, DynamicVariableDefinition>(
  DYNAMIC_VARIABLES.map((def) => [def.name.toLowerCase(), def])
)
DYNAMIC_MAP.set('$guid', DYNAMIC_MAP.get('$uuid')!)
DYNAMIC_MAP.set('$randomuuid', DYNAMIC_MAP.get('$uuid')!)
DYNAMIC_MAP.set('$isotimestamp', DYNAMIC_MAP.get('$isodate')!)

function parseDynamicToken(rawKey: string): { def: DynamicVariableDefinition; args?: string[] } | undefined {
  const trimmed = rawKey.trim()
  if (!trimmed.startsWith('$')) return undefined
  const callMatch = /^(\$[A-Za-z0-9_]+)\(([^)]*)\)$/.exec(trimmed)
  if (callMatch) {
    const def = DYNAMIC_MAP.get(callMatch[1].toLowerCase())
    if (!def) return undefined
    const args = callMatch[2]
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    return { def, args }
  }
  const def = DYNAMIC_MAP.get(trimmed.toLowerCase())
  return def ? { def } : undefined
}

export function getDynamicVariableDefinition(rawKey: string): DynamicVariableDefinition | undefined {
  return parseDynamicToken(rawKey)?.def
}

export function resolveDynamicVariable(rawKey: string): string | undefined {
  const parsed = parseDynamicToken(rawKey)
  if (!parsed) return undefined
  return parsed.def.resolve(parsed.args)
}
