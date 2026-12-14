export interface ParsedDataTable {
  format: 'json' | 'csv'
  columns: string[]
  rows: Array<Record<string, string>>
}

function parseCsvRecords(input: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }

    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }

  return rows.filter((entry) => entry.some((value) => value.trim().length > 0))
}

function stringifyCellValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

export function parseSequenceDataInput(rawText: string): ParsedDataTable {
  const trimmed = rawText.trim()
  if (!trimmed) {
    throw new Error('Data input is empty. Provide a JSON array or CSV with a header row.')
  }

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error('Invalid JSON data. Expected an array of objects, e.g. [{"email":"a@b.com"}].')
    }
    const items = Array.isArray(parsed) ? parsed : [parsed]
    if (items.length === 0) {
      throw new Error('JSON data array is empty.')
    }
    const columnSet = new Set<string>()
    const rows: Array<Record<string, string>> = []
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new Error(`JSON row ${i + 1} must be an object with key/value pairs.`)
      }
      const record: Record<string, string> = {}
      for (const [key, value] of Object.entries(item)) {
        const cleanKey = key.trim()
        if (!cleanKey) continue
        columnSet.add(cleanKey)
        record[cleanKey] = stringifyCellValue(value)
      }
      rows.push(record)
    }
    const columns = [...columnSet]
    if (columns.length === 0) {
      throw new Error('JSON rows must include at least one column key.')
    }
    return { format: 'json', columns, rows }
  }

  const records = parseCsvRecords(trimmed)
  if (records.length < 2) {
    throw new Error('CSV must include a header row and at least one data row.')
  }
  const columns = records[0].map((col) => col.trim())
  if (columns.every((col) => !col)) {
    throw new Error('CSV header row cannot be empty.')
  }
  const rows: Array<Record<string, string>> = []
  for (let i = 1; i < records.length; i += 1) {
    const rawRow = records[i]
    const record: Record<string, string> = {}
    for (let colIdx = 0; colIdx < columns.length; colIdx += 1) {
      const key = columns[colIdx]
      if (!key) continue
      record[key] = (rawRow[colIdx] ?? '').trim()
    }
    rows.push(record)
  }

  return { format: 'csv', columns: columns.filter(Boolean), rows }
}
