export function normalizeHttpUrl(value: string): string {
  const trimmed = value.trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  if (/^\{\{\s*[^{}]+?\s*\}\}/.test(trimmed)) return trimmed
  if (trimmed.startsWith('//')) return `http:${trimmed}`
  return `http://${trimmed}`
}
