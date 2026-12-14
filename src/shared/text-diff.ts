export interface DiffLine {
  type: 'equal' | 'add' | 'remove'
  text: string
  oldLine?: number
  newLine?: number
}

export interface LineDiffResult {
  lines: DiffLine[]
  added: number
  removed: number
  unchanged: number
  truncated?: boolean
}

const MAX_DIFF_LINES = 600

export function computeLineDiff(previousText: string, currentText: string): LineDiffResult {
  const prevLines = previousText ? previousText.replace(/\r\n/g, '\n').split('\n') : []
  const currLines = currentText ? currentText.replace(/\r\n/g, '\n').split('\n') : []

  const truncated = prevLines.length > MAX_DIFF_LINES || currLines.length > MAX_DIFF_LINES
  const a = prevLines.slice(0, MAX_DIFF_LINES)
  const b = currLines.slice(0, MAX_DIFF_LINES)
  const n = a.length
  const m = b.length

  // Standard LCS dynamic programming table
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]
      }
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  let added = 0
  let removed = 0
  let unchanged = 0

  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push({ type: 'equal', text: a[i], oldLine: i + 1, newLine: j + 1 })
      unchanged += 1
      i += 1
      j += 1
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push({ type: 'remove', text: a[i], oldLine: i + 1 })
      removed += 1
      i += 1
    } else {
      lines.push({ type: 'add', text: b[j], newLine: j + 1 })
      added += 1
      j += 1
    }
  }

  while (i < n) {
    lines.push({ type: 'remove', text: a[i], oldLine: i + 1 })
    removed += 1
    i += 1
  }

  while (j < m) {
    lines.push({ type: 'add', text: b[j], newLine: j + 1 })
    added += 1
    j += 1
  }

  return { lines, added, removed, unchanged, ...(truncated ? { truncated: true } : {}) }
}
