import type { HistoryEntry } from '../shared/domain'
import type { RunReport } from '../shared/testing'

export interface SecretCipher {
  encrypt(value: string): string
  decrypt(value: string): string
}

export function redactDeep<T>(value: T, secrets: Iterable<string>): T {
  if (typeof value === 'string') return redactSecrets(value, secrets) as T
  if (Array.isArray(value)) return value.map((entry) => redactDeep(entry, secrets)) as T
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactDeep(entry, secrets)])
    ) as T
  }
  return value
}

export function redactHistoryEntry(entry: HistoryEntry, secrets: Iterable<string>): HistoryEntry {
  return redactDeep(entry, [...secrets])
}

export function redactRunReport(report: RunReport, secrets: Iterable<string>): RunReport {
  return redactDeep(report, [...secrets])
}

export const REDACTED_VALUE = '••••••••'

export function redactSecrets(text: string, secrets: Iterable<string>): string {
  const values = new Set<string>()
  for (const secret of secrets) {
    if (!secret) continue
    values.add(secret)
    try {
      values.add(encodeURIComponent(secret))
    } catch {
      // URLSearchParams safely normalizes even malformed surrogate pairs.
    }
    values.add(new URLSearchParams([['secret', secret]]).toString().slice('secret='.length))
  }

  const sortedValues = [...values]
    .sort((left, right) => right.length - left.length)

  return sortedValues.reduce(
    (result, secret) => result.split(secret).join(REDACTED_VALUE),
    text
  )
}
