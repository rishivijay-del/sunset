/**
 * Input validation, SOQL escaping, path containment and log sanitising.
 *
 * Every value that comes from a CLI flag, a config file, a plan/capsule file, Git, Copado or a Salesforce
 * org passes through one of these before it reaches a query, a file path, a child process or the terminal.
 * (Addresses CWE-20, CWE-22, CWE-73, CWE-89/943, CWE-116, CWE-117, CWE-770.)
 */
import { isAbsolute, resolve, sep } from 'node:path'

export class InputError extends Error {}

// ---------------------------------------------------------------- text / logs (CWE-117, CWE-116)
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/g

/** Make untrusted text safe to print: no escape sequences, no control characters, bounded length. */
/** Hard ceilings for every bounded helper below: a caller can lower a limit, never raise it (CWE-770). */
const HARD_MAX_TEXT = 1_000_000
const HARD_MAX_IN = 500
const capTo = (requested: number, hardMax: number) =>
  typeof requested === 'number' && Number.isFinite(requested) && requested >= 1 ? Math.min(Math.floor(requested), hardMax) : hardMax

export function clean(value: unknown, max = 4000): string {
  max = capTo(max, HARD_MAX_TEXT)
  const s = String(value ?? '').replace(ANSI, '').replace(/\r\n?/g, '\n').replace(CONTROL, '')
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** Same as clean(), but on one line (for values embedded in a log line). */
export const cleanLine = (value: unknown, max = 500) => clean(value, max).replace(/\s*\n\s*/g, ' ')

/** Escape a value for a Markdown table cell. */
export const mdCell = (value: unknown) => cleanLine(value, 300).replace(/\|/g, '\\|')

// ---------------------------------------------------------------- Salesforce names (CWE-20, SOQL injection)
const API_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/
const SF_ID = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/

/** A Salesforce API name (object, field, flow, report or permission set developer name). */
export function apiName(value: unknown, what = 'API name'): string {
  if (typeof value !== 'string' || !API_NAME.test(value) || value.includes('__c__') || /__$/.test(value.replace(/__c$/i, ''))) {
    throw new InputError(`Invalid ${what}: "${cleanLine(value, 80)}" (letters, digits and _ only)`)
  }
  return value
}

export const isApiName = (value: unknown) => typeof value === 'string' && API_NAME.test(value)

/** Object.Field__c, both parts validated; only custom fields can be retired. */
export function qualifiedField(value: unknown): { object: string; field: string; qualified: string } {
  const parts = typeof value === 'string' ? value.split('.') : []
  if (parts.length !== 2) throw new InputError(`Expected Object.Field__c, got "${cleanLine(value, 120)}"`)
  const object = apiName(parts[0], 'object name')
  const field = apiName(parts[1], 'field name')
  if (!/__c$/i.test(field)) throw new InputError(`Only custom fields (ending in __c) can be retired, got "${field}"`)
  return { object, field, qualified: `${object}.${field}` }
}

export function sfId(value: unknown, what = 'Salesforce ID'): string {
  if (typeof value !== 'string' || !SF_ID.test(value)) throw new InputError(`Invalid ${what}: "${cleanLine(value, 40)}"`)
  return value
}

export const isSfId = (value: unknown) => typeof value === 'string' && SF_ID.test(value)

/** A SOQL string literal with quotes and backslashes escaped. */
export function soqlString(value: string): string {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`
}

/** A SOQL IN-list of string literals (bounded). */
export function soqlIn(values: string[], max = 500): string {
  max = capTo(max, HARD_MAX_IN)
  if (!values.length) throw new InputError('Empty IN list')
  return values.slice(0, max).map(soqlString).join(',')
}

/** A SOQL datetime literal (UTC, seconds precision) from anything Date can parse. */
export function soqlDateTime(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(d.getTime())) throw new InputError(`Invalid date/time: "${cleanLine(value, 40)}"`)
  return `${d.toISOString().slice(0, 19)}Z`
}

export function intInRange(value: unknown, min: number, max: number, what: string): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new InputError(`${what} must be a whole number from ${min} to ${max}`)
  return n
}

// ---------------------------------------------------------------- Copado / Git / config identifiers (CWE-20, CWE-88)
/** A user story reference: US-0000123 or a Salesforce record ID. */
export function storyRef(value: unknown): string {
  if (typeof value !== 'string' || !(/^US-\d{1,10}$/i.test(value) || SF_ID.test(value))) {
    throw new InputError(`Invalid user story: "${cleanLine(value, 40)}" (expected US-0000123 or a record ID)`)
  }
  return value
}

/** A plan or capsule id (also used as a file name). */
export function stateId(value: unknown, what = 'plan id'): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(value) || value.includes('..')) {
    throw new InputError(`Invalid ${what}: "${cleanLine(value, 80)}"`)
  }
  return value
}

export function envName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/.test(value) || value.includes('..')) {
    throw new InputError(`Invalid environment name: "${cleanLine(value, 60)}"`)
  }
  return value
}

export function orgAlias(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._@+-]{0,119}$/.test(value)) throw new InputError(`Invalid org alias: "${cleanLine(value, 60)}"`)
  return value
}

/** A Git branch/ref name; never starts with "-" so it can't be read as an option. */
export function gitRef(value: unknown, what = 'Git ref'): string {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_][A-Za-z0-9._/@-]{0,199}$/.test(value) ||
    value.includes('..') ||
    value.includes('//') ||
    value.endsWith('/') ||
    value.endsWith('.lock')
  ) {
    throw new InputError(`Invalid ${what}: "${cleanLine(value, 80)}"`)
  }
  return value
}

// ---------------------------------------------------------------- paths (CWE-22, CWE-73)
/** A relative path with no traversal, no absolute root and no NUL bytes; returns it in POSIX form. */
export function relPath(value: unknown, what = 'path'): string {
  if (typeof value !== 'string' || !value || value.includes('\0')) throw new InputError(`Invalid ${what}`)
  const posix = value.replace(/\\/g, '/')
  if (isAbsolute(value) || posix.startsWith('/') || /^[A-Za-z]:/.test(posix) || posix.split('/').some((p) => p === '..')) {
    throw new InputError(`Unsafe ${what}: "${cleanLine(value, 160)}" must be relative and stay inside the project`)
  }
  return posix.replace(/^(\.\/)+/, '')
}

/** Resolve `rel` under `root` and refuse anything that escapes it. */
export function within(root: string, rel: string, what = 'path'): string {
  const base = resolve(root)
  const full = resolve(base, relPath(rel, what))
  if (full !== base && !full.startsWith(base + sep)) throw new InputError(`Unsafe ${what}: "${cleanLine(rel, 160)}" escapes ${base}`)
  return full
}

/** Validate a free-text note supplied on the command line. */
export function note(value: unknown, max = 500): string {
  max = capTo(max, 2_000)
  const s = cleanLine(value, max).trim()
  if (!s) throw new InputError('Text must not be empty')
  return s
}
