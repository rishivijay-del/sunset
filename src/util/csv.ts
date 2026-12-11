/** Minimal RFC 4180 CSV parse/serialize (quoted fields, embedded commas/newlines). */

/** Upper bounds for one CSV (CWE-770). Field backups are one ID and one value per record. */
export const MAX_CSV_CHARS = 200 * 1024 * 1024
export const MAX_CSV_ROWS = 2_000_000
export const MAX_CSV_COLUMNS = 500

/** A caller-supplied limit, clamped to 1..hardMax (anything invalid means hardMax). */
export function capLimit(requested: number | undefined, hardMax: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested < 1) return hardMax
  return Math.min(Math.floor(requested), hardMax)
}

export function parseCsv(text: string, limits: { maxChars?: number; maxRows?: number; maxColumns?: number } = {}): string[][] {
  // Callers may only tighten the limits, never raise them above the hard maximums (CWE-770).
  const maxChars = capLimit(limits.maxChars, MAX_CSV_CHARS)
  const maxRows = capLimit(limits.maxRows, MAX_CSV_ROWS)
  const maxColumns = capLimit(limits.maxColumns, MAX_CSV_COLUMNS)
  if (typeof text !== 'string') throw new TypeError('CSV input must be text')
  if (text.length > maxChars) throw new Error(`CSV input too large (${text.length} characters, limit ${maxChars})`)
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i++
        } else inQuotes = false
      } else cell += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ',') {
      row.push(cell)
      cell = ''
      if (row.length > maxColumns) throw new Error(`CSV row has more than ${maxColumns} columns`)
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      if (rows.length > maxRows) throw new Error(`CSV has more than ${maxRows} rows`)
      row = []
      cell = ''
    } else cell += ch
  }
  if (cell !== '' || row.length) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.length > 1 || r[0] !== '')
}

/** A cell a spreadsheet would run as a formula: starts (after spaces/invisible characters) with = + - @ or a tab/CR. */
const FORMULA_START = /^[\s\u200B-\u200D\uFEFF]*[=+\-@\t\r]/

/**
 * Serialise rows as CSV.
 *
 * By default every cell that a spreadsheet would treat as a formula is prefixed with a single quote, so a value
 * that came from an org can't run when someone opens the file in Excel or Sheets (CSV/formula injection).
 *
 * `forUpload: true` is only for files that go straight back into Salesforce through the Bulk API and are never
 * opened by a person: there the quote would change the stored data, and Salesforce never evaluates formulas.
 * Those files are written under .sunset/ (git-ignored) and the values are still quoted correctly.
 */
export function toCsv(rows: string[][], opts: { forUpload?: boolean } = {}): string {
  if (rows.length > MAX_CSV_ROWS) throw new Error(`CSV has more than ${MAX_CSV_ROWS} rows`)
  const neutralise = (v: string) => (!opts.forUpload && FORMULA_START.test(v) ? `'${v}` : v)
  const q = (raw: string) => {
    const v = neutralise(String(raw ?? ''))
    return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
  }
  return rows.map((r) => r.map((v) => q(v ?? '')).join(',')).join('\n') + '\n'
}

/** Rows as objects keyed by header. */
export function csvObjects(text: string): Record<string, string>[] {
  const [header, ...rest] = parseCsv(text)
  if (!header) return []
  return rest.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])))
}
