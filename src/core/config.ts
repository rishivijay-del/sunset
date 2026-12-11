/**
 * Sunset configuration (.sunset.json in the project root).
 *
 * Every external command Sunset runs is a template here, so if your Agentia
 * CLI version uses different flag names you fix it in .sunset.json, not in code.
 * Placeholders like {story} are filled in at run time.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { cleanLine, envName, gitRef, InputError, intInRange, orgAlias, relPath, sfId, soqlDateTime, within } from '../util/safe.js'

export interface EnvironmentConfig {
  name: string // e.g. DEV, UAT, PROD (as named in your Copado pipeline)
  sfAlias: string // Salesforce CLI alias for this org (sf org login web --alias ...)
  credentialId?: string // Copado credential ID for this environment
  orgId?: string // Salesforce org ID (00D...)
  branch?: string // Git branch Copado uses for this environment (e.g. dev, uat, main)
  isProduction?: boolean
}

export type CommitMode = 'cli' | 'agent' | 'git'
export type DeletionPath = 'auto' | 'A' | 'B' | 'C'

export interface SunsetConfig {
  repo: string
  packageDir: string
  pipelineId: string
  copadoProjectId?: string // Copado Project record ID, if `cicd work create` needs it ({copadoProjectId})
  apiVersion: string
  environments: EnvironmentConfig[]
  crt: { projectId: string; jobId: string; enabled: boolean }
  commitMode: CommitMode
  deletionPath: DeletionPath
  featureBranchPrefix: string
  gitRemote: string
  quarantineDays: number
  usage: { recentDays: number; cautionFillRatePct: number; staleDays: number; ignoreWritesBefore?: string }
  fieldLimit: number
  testLevelNonProd: string
  testLevelProd: string
  slackWebhookEnvVar: string
  inFlightExcludedStatuses: string[]
  commands: Record<string, string[]>
}

/** Default command templates. [verify] ones: confirm with `agentia <topic> --help`. */
export const DEFAULT_COMMANDS: Record<string, string[]> = {
  // All verified against the agentia CLI's own command manifest (beta, Oct 2026).
  // {?key} = optional: if the value is empty, the flag before it is dropped too.
  authGet: ['auth', 'get', '--json'],
  workList: ['cicd', 'work', 'list', '--page-size', '200', '--json'],
  workFindByName: ['cicd', 'work', 'list', '--name', '{story}', '--json'],
  workGet: ['cicd', 'work', 'get', '{story}', '--json'], // takes the record ID (a0...)
  workCreate: ['cicd', 'work', 'create', '--title', '{title}', '--functional-requirements', '{description}', '--project', '{?copadoProjectId}', '--source-credential', '{?credentialId}', '--json'],
  workUpdate: ['cicd', 'work', 'update', '{story}', '--status', '{status}', '--json'],
  // Body on stdin: {"message": "...", "changes": [{"a": "Add|Delete", "c": "SFDX", "n": "<name>", "t": "<type>"}]}
  commitCreate: ['cicd', 'work', 'commit', '{story}', '--cloud', '--stdin', '--wait', '--json'],
  // Moving a story to the next environment (verified live on a Playground pipeline):
  //   work set <story>  → makes it the active work item (needs a clean tracked working tree)
  //   work submit --done → creates the promotion to the next environment, merges AND deploys
  // Sunset then polls the story's promotions until the one for that environment completes.
  workSet: ['cicd', 'work', 'set', '{story}', '--json'],
  workSubmitDone: ['cicd', 'work', 'submit', '--done', '--skip-local-tests', '--skip-pull-request', '--json'],
  workPromote: ['cicd', 'work', 'promote', '{story}', '--cloud', '--deploy', '--wait', '--json'],
  promotionList: ['cicd', 'promotion', 'list', '--work-id', '{story}', '--json'],
  promotionRun: ['cicd', 'promotion', 'run', '{promotionId}', '--operation', 'merge_and_deploy', '--wait', '--json'],
  dependencyList: [
    'cicd', 'metadata', 'dependency', 'list', '--metadata-type', '{type}', '--metadata-name', '{name}',
    '--source-credential-id', '{credentialId}', '--source-org-id', '{orgId}', '--pipeline-id', '{pipelineId}', '--json',
  ],
  metadataContentGet: ['cicd', 'metadata', 'content', 'get', '--api-name', '{name}', '--metadata-type', '{type}', '--pipeline-id', '{pipelineId}', '--json'],
  aiAsk: ['ai', 'agent', 'ask', '-p', '{prompt}', '--agent', '{agent}', '--json'],
  deploymentStepList: ['cicd', 'work', 'deployment-step', 'list', '--user-story', '{story}', '--json'],
  testingJobList: ['testing', 'job', 'list', '-p', '{projectId}', '--json'],
  // Waits for the CRT result in one call
  testingRun: ['testing', 'job', 'run', '{jobId}', '-p', '{projectId}', '--wait-for-result', '--timeout', '30', '--no-exit-code', '--json'],
  testingGet: ['testing', 'build', 'get', '{buildId}', '-p', '{projectId}', '-j', '{jobId}', '--json'],
  testingLogs: ['testing', 'build', 'logs', '{buildId}', '-p', '{projectId}', '-j', '{jobId}', '-o', '{outputDir}'],
}

const DEFAULTS: SunsetConfig = {
  repo: '.',
  packageDir: 'force-app',
  pipelineId: '',
  apiVersion: '62.0',
  environments: [
    { name: 'DEV', sfAlias: 'sunset-dev', branch: 'dev' },
    { name: 'UAT', sfAlias: 'sunset-uat', branch: 'uat' },
    { name: 'PROD', sfAlias: 'sunset-prod', branch: 'main', isProduction: true },
  ],
  crt: { projectId: '', jobId: '', enabled: false },
  commitMode: 'cli',
  deletionPath: 'auto',
  featureBranchPrefix: 'feature/',
  gitRemote: 'origin',
  quarantineDays: 14,
  usage: { recentDays: 30, cautionFillRatePct: 5, staleDays: 365 },
  fieldLimit: 500,
  testLevelNonProd: '', // empty = let Salesforce choose (required for Developer Edition / production orgs)
  testLevelProd: '',
  slackWebhookEnvVar: 'SUNSET_SLACK_WEBHOOK',
  inFlightExcludedStatuses: ['Completed', 'Cancelled', 'Canceled', 'Done', 'Closed', 'Rejected'],
  commands: {},
}

export interface LoadedConfig extends SunsetConfig {
  root: string // absolute project root
  stateDir: string // absolute .sunset directory
  configPath?: string
}

/**
 * The config file to read: .sunset.json in the project folder, or an explicit --config path that must be a
 * .json file inside that same folder. Symlinks are resolved first, so a link can't point outside it (CWE-22).
 */
export function configPathWithin(cwd: string, explicitPath?: string): string {
  const projectRoot = realpathSync(resolve(cwd))
  if (explicitPath === undefined) {
    const def = join(projectRoot, '.sunset.json')
    if (!existsSync(def)) return def
    const real = realpathSync(def)
    const rel = relative(projectRoot, real)
    if (rel.startsWith('..') || isAbsolute(rel)) throw new InputError('.sunset.json must not link outside the project folder')
    return real
  }
  if (typeof explicitPath !== 'string' || explicitPath.includes('\0') || !/\.json$/i.test(explicitPath)) throw new InputError('--config must point to a .json file')
  const candidate = resolve(projectRoot, explicitPath)
  if (!existsSync(candidate)) throw new InputError(`--config file not found: ${cleanLine(explicitPath, 160)}`)
  const real = realpathSync(candidate)
  const rel = relative(projectRoot, real)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new InputError('--config must be a file inside the project folder')
  return real
}

export function loadConfig(cwd = process.cwd(), explicitPath?: string): LoadedConfig {
  const path = configPathWithin(cwd, explicitPath)
  let user: Partial<SunsetConfig> = {}
  if (existsSync(path)) {
    if (statSync(path).size > 1024 * 1024) throw new InputError(`${path} is larger than 1 MB`)
    try {
      user = JSON.parse(readFileSync(path, 'utf8'))
    } catch (err) {
      throw new Error(`Could not parse ${path}: ${(err as Error).message}`)
    }
  }
  const merged: SunsetConfig = {
    ...DEFAULTS,
    ...user,
    crt: { ...DEFAULTS.crt, ...(user.crt ?? {}) },
    usage: { ...DEFAULTS.usage, ...(user.usage ?? {}) },
    commands: { ...DEFAULT_COMMANDS, ...(user.commands ?? {}) },
    environments: user.environments?.length ? user.environments : DEFAULTS.environments,
  }
  validateConfig(merged)
  const base = existsSync(path) ? join(path, '..') : cwd
  const root = merged.repo === '.' ? resolve(base) : within(base, merged.repo, 'repo')
  return { ...merged, root, stateDir: join(root, '.sunset'), configPath: existsSync(path) ? path : undefined }
}

/** Everything in .sunset.json ends up in queries, file names, Git refs or child processes: validate it all. */
export function validateConfig(c: SunsetConfig): SunsetConfig {
  if (c.repo !== '.') relPath(c.repo, 'repo')
  relPath(c.packageDir, 'packageDir')
  if (c.pipelineId) sfId(c.pipelineId, 'pipelineId')
  if (c.copadoProjectId) sfId(c.copadoProjectId, 'copadoProjectId')
  if (!/^\d{2}\.\d$/.test(String(c.apiVersion))) throw new InputError(`apiVersion must look like 62.0, got "${cleanLine(c.apiVersion, 20)}"`)
  if (!Array.isArray(c.environments) || c.environments.length < 2 || c.environments.length > 20) throw new InputError('environments must list 2 to 20 environments')
  const names = new Set<string>()
  for (const e of c.environments) {
    envName(e.name)
    if (names.has(e.name.toLowerCase())) throw new InputError(`Duplicate environment name ${e.name}`)
    names.add(e.name.toLowerCase())
    orgAlias(e.sfAlias)
    if (e.branch) gitRef(e.branch, `branch of ${e.name}`)
    if (e.credentialId) sfId(e.credentialId, `credentialId of ${e.name}`)
    if (e.orgId) sfId(e.orgId, `orgId of ${e.name}`)
  }
  gitRef(c.gitRemote, 'gitRemote')
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,40}$/.test(c.featureBranchPrefix) || c.featureBranchPrefix.includes('..')) throw new InputError('featureBranchPrefix is invalid')
  intInRange(c.quarantineDays, 0, 365, 'quarantineDays')
  intInRange(c.fieldLimit, 1, 5000, 'fieldLimit')
  intInRange(c.usage.recentDays, 1, 3650, 'usage.recentDays')
  intInRange(c.usage.staleDays, 1, 3650, 'usage.staleDays')
  if (typeof c.usage.cautionFillRatePct !== 'number' || c.usage.cautionFillRatePct < 0 || c.usage.cautionFillRatePct > 100) throw new InputError('usage.cautionFillRatePct must be 0 to 100')
  if (c.usage.ignoreWritesBefore) soqlDateTime(c.usage.ignoreWritesBefore)
  for (const level of [c.testLevelNonProd, c.testLevelProd]) {
    if (level && !['NoTestRun', 'RunSpecifiedTests', 'RunLocalTests', 'RunAllTestsInOrg'].includes(level)) throw new InputError(`Unknown test level ${cleanLine(level, 30)}`)
  }
  if (!/^[A-Z_][A-Z0-9_]{0,60}$/.test(c.slackWebhookEnvVar)) throw new InputError('slackWebhookEnvVar must be an environment variable name')
  if (!['cli', 'agent', 'git'].includes(c.commitMode)) throw new InputError('commitMode must be cli, agent or git')
  if (!['auto', 'A', 'B', 'C'].includes(c.deletionPath)) throw new InputError('deletionPath must be auto, A, B or C')
  if (c.crt?.enabled) {
    if (c.crt.projectId && !/^[A-Za-z0-9_-]{1,64}$/.test(String(c.crt.projectId))) throw new InputError('crt.projectId is invalid')
    if (c.crt.jobId && !/^[A-Za-z0-9_-]{1,64}$/.test(String(c.crt.jobId))) throw new InputError('crt.jobId is invalid')
  }
  for (const [key, tpl] of Object.entries(c.commands)) {
    if (!/^[A-Za-z]{1,40}$/.test(key) || !Array.isArray(tpl) || tpl.length === 0 || tpl.length > 60 || !tpl.every((p) => typeof p === 'string' && p.length <= 200 && !p.includes('\0'))) {
      throw new InputError(`commands.${cleanLine(key, 40)} must be a list of words`)
    }
    if (tpl[0].startsWith('-')) throw new InputError(`commands.${key} must start with an Agentia topic, not a flag`)
  }
  return c
}

export function envByName(cfg: SunsetConfig, name: string): EnvironmentConfig {
  const env = cfg.environments.find((e) => e.name.toLowerCase() === name.toLowerCase())
  if (!env) throw new Error(`Environment "${name}" is not in .sunset.json (known: ${cfg.environments.map((e) => e.name).join(', ')})`)
  return env
}

export const sourceEnv = (cfg: SunsetConfig) => cfg.environments[0]
export const prodEnv = (cfg: SunsetConfig) => cfg.environments.find((e) => e.isProduction) ?? cfg.environments[cfg.environments.length - 1]

// ---------------------------------------------------------------- command values (CWE-78, CWE-88)
// Commands run without a shell (argument arrays, see core/runner.ts), so shell metacharacters are inert.
// What remains is option injection and malformed IDs, so every value is checked against the kind of
// value its placeholder expects before it reaches the argument list.
const ID_KEYS = new Set(['story', 'promotionId', 'credentialId', 'orgId', 'pipelineId', 'copadoProjectId'])
const TOKEN_KEYS = new Set(['projectId', 'jobId', 'buildId', 'agent'])
const TEXT_LIMITS: Record<string, number> = { title: 255, description: 32_000, prompt: 400_000, message: 2_000 }

/** Check (and minimally normalise) one value for a command placeholder. Exported for tests and adapters. */
export function commandValue(key: string, raw: string | number): string {
  const v = String(raw)
  if (/[\u0000]/.test(v)) throw new InputError(`Value for {${key}} contains a NUL byte`)
  if (ID_KEYS.has(key)) {
    if (key === 'story' ? !(/^US-\d{1,10}$/i.test(v) || /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/.test(v)) : !/^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/.test(v)) {
      throw new InputError(`Invalid value for {${key}}: "${cleanLine(v, 40)}"`)
    }
    return v
  }
  if (TOKEN_KEYS.has(key)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v)) throw new InputError(`Invalid value for {${key}}: "${cleanLine(v, 40)}"`)
    return v
  }
  if (key === 'status') {
    if (!/^[A-Za-z][A-Za-z ]{0,39}$/.test(v)) throw new InputError(`Invalid status "${cleanLine(v, 40)}"`)
    return v
  }
  if (key === 'type') {
    if (!/^[A-Za-z][A-Za-z0-9]{0,79}$/.test(v)) throw new InputError(`Invalid metadata type "${cleanLine(v, 40)}"`)
    return v
  }
  if (key === 'name') {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.\- ]{0,254}$/.test(v)) throw new InputError(`Invalid metadata name "${cleanLine(v, 80)}"`)
    return v
  }
  if (key === 'outputDir') return relPath(v, 'output folder')
  // Free text (titles, descriptions, AI prompts): any printable text, bounded, and never read as an option.
  const max = TEXT_LIMITS[key] ?? 1_000
  if (v.length > max) throw new InputError(`Value for {${key}} is longer than ${max} characters`)
  const text = v.replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  return text.startsWith('-') ? ` ${text}` : text
}

/** Validate every value that a command template may receive. */
export function commandValues(values: Record<string, string | number | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  for (const [key, v] of Object.entries(values)) {
    if (!/^\w{1,40}$/.test(key)) throw new InputError(`Invalid placeholder name "${cleanLine(key, 40)}"`)
    out[key] = v === undefined || v === '' ? undefined : commandValue(key, v)
  }
  return out
}

/** Fill {placeholders} in a command template. Missing values fail loudly (never guess IDs). */
export function fillTemplate(template: string[], rawValues: Record<string, string | number | undefined>): string[] {
  const values = commandValues(rawValues)
  const out: string[] = []
  for (const part of template) {
    const opt = /^\{\?(\w+)\}$/.exec(part)
    if (opt) {
      const v = values[opt[1]]
      if (v === undefined || v === '') {
        if (out.length && out[out.length - 1].startsWith('-')) out.pop() // drop the flag too
      } else out.push(String(v))
      continue
    }
    out.push(
      part.replace(/\{(\w+)\}/g, (_, key: string) => {
        const v = values[key]
        if (v === undefined || v === '') throw new Error(`Missing value for {${key}} in command: ${template.join(' ')}`)
        return String(v)
      }),
    )
  }
  return out
}
