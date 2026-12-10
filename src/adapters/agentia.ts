/**
 * Copado (Agentia CLI) adapter. Every call Sunset makes to Copado goes
 * through here, using the command templates from .sunset.json.
 * Covers all three Copado API surfaces: CI/CD, AI, and Robotic Testing.
 */
import { fillTemplate, type SunsetConfig, commandValues } from '../core/config.js'
import { runJson, run } from '../core/runner.js'
import { pick, resultOf, rowsOf } from '../util/index.js'
import { clean, cleanLine, isSfId, sfId, storyRef } from '../util/safe.js'

const AGENTS: AgentId[] = ['plan', 'build', 'test', 'release', 'operate']
const MAX_PROMPT = 400_000
const MAX_ANSWER = 1_000_000

export type AgentId = 'plan' | 'build' | 'test' | 'release' | 'operate'

export interface Story {
  id: string // record ID or name, whatever the CLI accepts
  name: string // e.g. US-0000123
  title: string
  status: string
  owner?: string
  description?: string
  raw: any
}

export function normalizeStory(raw: any): Story {
  return {
    id: cleanLine(pick(raw, ['Id', 'id', 'recordId', 'workId']) ?? pick(raw, ['Name', 'name']) ?? '', 40),
    name: cleanLine(pick(raw, ['Name', 'name', 'userStoryName', 'reference', 'key']) ?? '', 40),
    title: cleanLine(pick(raw, ['copado__User_Story_Title__c', 'title', 'Title', 'subject', 'summary']) ?? '', 255),
    status: cleanLine(pick(raw, ['copado__Status__c', 'status', 'Status', 'state']) ?? '', 60),
    owner: pick(raw, ['ownerName', 'Owner.Name', 'owner', 'assignee', 'developer']) ? cleanLine(pick(raw, ['ownerName', 'Owner.Name', 'owner', 'assignee', 'developer']), 120) : undefined,
    description: pick(raw, ['copado__Functional_Specifications__c', 'description', 'Description']) ? clean(pick(raw, ['copado__Functional_Specifications__c', 'description', 'Description']), 30000) : undefined,
    raw,
  }
}

export class Agentia {
  constructor(private readonly cfg: SunsetConfig, private readonly bin = 'agentia') {}

  private cmd(key: string, values: Record<string, string | number | undefined> = {}, opts: { input?: string; allowFail?: boolean; timeoutMs?: number } = {}) {
    const template = this.cfg.commands[key]
    if (!template) throw new Error(`No command template "${key}" in config`)
    // Every value is checked for the kind of value its placeholder expects (IDs, names, bounded text),
    // and runJson passes the result as an argument array with no shell.
    const safeValues = commandValues({ pipelineId: this.cfg.pipelineId, ...values })
    const args = fillTemplate(template, safeValues)
    // Retry transient Copado gateway errors (HTTP 5xx) a few times before giving up.
    for (let attempt = 1; ; attempt++) {
      try {
        return runJson(this.bin, args, { cwd: (this.cfg as any).root, ...opts })
      } catch (err) {
        const msg = (err as Error).message
        if (attempt >= 3 || !/Gateway request failed \(5\d\d\)|statusCode"?\s*:\s*5\d\d|ECONNRESET|ETIMEDOUT/i.test(msg)) throw err
        const waitMs = attempt * 15_000
        process.stderr.write(`Copado returned a temporary error; retrying in ${waitMs / 1000}s (attempt ${attempt + 1}/3)\n`)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs)
      }
    }
  }

  // ---------- setup ----------
  auth(): any {
    return this.cmd('authGet', {}, { allowFail: true }).data
  }

  // ---------- CI/CD ----------
  listStories(): Story[] {
    return rowsOf(this.cmd('workList').data).map(normalizeStory)
  }

  /** Resolve a story name (US-0000123) to its record ID; record IDs pass through. */
  resolveStoryId(story: string): string {
    storyRef(story)
    if (!/^US-\d+/i.test(story)) return story
    const rows = rowsOf(this.cmd('workFindByName', { story }).data).map(normalizeStory)
    const hit = rows.find((r) => r.name.toLowerCase() === story.toLowerCase()) ?? rows[0]
    if (!hit?.id || !isSfId(hit.id)) throw new Error(`Could not find user story ${story} in Copado`)
    return hit.id
  }

  getStory(story: string): Story {
    return normalizeStory(resultOf(this.cmd('workGet', { story: this.resolveStoryId(story) }).data))
  }

  createStory(title: string, description: string): Story {
    const src = this.cfg.environments[0]
    const data = resultOf(this.cmd('workCreate', { title, description, credentialId: src?.credentialId, orgId: src?.orgId, copadoProjectId: (this.cfg as any).copadoProjectId }).data)
    const s = normalizeStory(Array.isArray(data) ? data[0] : data)
    if (!s.title) s.title = title
    return s
  }

  updateStoryStatus(story: string, status: string) {
    return this.cmd('workUpdate', { story, status }, { allowFail: true }).data
  }

  dependencies(type: string, name: string, env: { credentialId?: string; orgId?: string }): any[] {
    const { data } = this.cmd('dependencyList', { type, name, credentialId: env.credentialId, orgId: env.orgId })
    return rowsOf(data)
  }

  metadataContent(type: string, name: string): string {
    const { data } = this.cmd('metadataContentGet', { type, name })
    const r = resultOf(data)
    return String(pick(r, ['content', 'body', 'source', 'xml']) ?? JSON.stringify(r))
  }

  /** Copado cloud commit: retrieves the components from the story's source org into its feature branch. */
  commit(story: string, message: string, changes: { type: string; name: string; action: 'add' | 'delete' }[]) {
    const body = JSON.stringify({
      message,
      changes: changes.map((ch) => ({ a: ch.action === 'delete' ? 'Delete' : 'Add', c: 'SFDX', n: ch.name, t: ch.type })),
    })
    return this.cmd('commitCreate', { story: this.resolveStoryId(story), message }, { input: body, timeoutMs: 45 * 60_000 }).data
  }

  /** Promote the story to its next environment (used only if submit is unavailable). */
  promoteStory(story: string): any {
    return resultOf(this.cmd('workPromote', { story: this.resolveStoryId(story) }, { timeoutMs: 90 * 60_000 }).data)
  }

  /** Make the story the active work item (checks out feature/<story> locally). */
  setActiveStory(story: string) {
    return this.cmd('workSet', { story }, { timeoutMs: 10 * 60_000 }).data
  }

  /** Copado UI "Submit" (promote): creates the next promotion, merges and deploys. Returns immediately. */
  submitDone() {
    return this.cmd('workSubmitDone', {}, { timeoutMs: 20 * 60_000 }).data
  }

  /** The story's promotions, newest first, normalised. */
  storyPromotions(story: string): { id: string; name: string; status: string; from: string; to: string; promotionStatus: string; deployStatus: string }[] {
    return rowsOf(this.cmd('promotionList', { story: this.resolveStoryId(story) }).data)
      .map((p: any) => ({
        id: String(pick(p, ['id', 'Id']) ?? ''),
        name: String(pick(p, ['name', 'Name']) ?? ''),
        status: String(pick(p, ['status', 'Status']) ?? ''),
        from: String(pick(p, ['sourceEnvironmentName']) ?? ''),
        to: String(pick(p, ['destinationEnvironmentName']) ?? ''),
        promotionStatus: String(pick(p, ['lastPromotionExecutionStatus']) ?? ''),
        deployStatus: String(pick(p, ['lastDeploymentExecutionStatus']) ?? ''),
      }))
      .sort((x, y) => y.name.localeCompare(x.name))
  }

  promotions(story: string): any[] {
    return rowsOf(this.cmd('promotionList', { story }).data)
  }

  runPromotion(promotionId: string): any {
    return resultOf(this.cmd('promotionRun', { promotionId: sfId(promotionId, 'promotion ID') }, { timeoutMs: 60 * 60_000 }).data)
  }

  // ---------- AI (Plan, Build, Test, Release, Operate) ----------
  ask(agent: AgentId, prompt: string, timeoutMs = 5 * 60_000): string {
    if (!AGENTS.includes(agent)) throw new Error(`Unknown agent ${cleanLine(agent, 20)}`)
    if (prompt.length > MAX_PROMPT) throw new Error(`Prompt is too large (${prompt.length} characters, limit ${MAX_PROMPT})`)
    const { data } = this.cmd('aiAsk', { agent, prompt }, { timeoutMs })
    const r = resultOf(data)
    const text = typeof r === 'string' ? r : String(pick(r, ['answer', 'response', 'message', 'text', 'content', 'output']) ?? JSON.stringify(r))
    // Agent text is shown in the terminal and may become file content: strip terminal escape codes and NULs, bound the size.
    // eslint-disable-next-line no-control-regex
    return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x00/g, '').slice(0, MAX_ANSWER)
  }

  /** Ask an agent for JSON and parse it; returns undefined if the agent didn't comply. */
  askJson<T>(agent: AgentId, prompt: string): T | undefined {
    const text = this.ask(agent, `${prompt}\n\nRespond with ONLY valid JSON, no prose, no markdown fences.`)
    const cleaned = text.replace(/```(?:json)?/g, '').trim()
    const start = cleaned.search(/[{[]/)
    if (start < 0) return undefined
    try {
      return JSON.parse(cleaned.slice(start)) as T
    } catch {
      return undefined
    }
  }

  // ---------- Robotic Testing ----------
  /** Run the CRT smoke job and wait for its result in one call. */
  runTests(): { buildId: string; passed?: boolean; status: string; raw: any } {
    const { data } = this.cmd('testingRun', { projectId: this.cfg.crt.projectId, jobId: this.cfg.crt.jobId }, { timeoutMs: 40 * 60_000 })
    const r = resultOf(data)
    const status = String(pick(r, ['result', 'status', 'state', 'testResult', 'buildStatus']) ?? 'unknown')
    const s = status.toLowerCase()
    const passed = /pass|success|succeeded|finished/.test(s) ? true : /fail|error|abort/.test(s) ? false : undefined
    return { buildId: String(pick(r, ['buildId', 'id', 'runId', 'executionId', 'build']) ?? ''), passed, status, raw: r }
  }

  testStatus(buildId: string): { status: string; passed?: boolean; raw: any } {
    const { data } = this.cmd('testingGet', { buildId, projectId: this.cfg.crt.projectId, jobId: this.cfg.crt.jobId })
    const r = resultOf(data)
    const status = String(pick(r, ['status', 'state', 'result', 'testResult']) ?? 'unknown')
    const s = status.toLowerCase()
    const passed = /pass|success|succeeded/.test(s) ? true : /fail|error/.test(s) ? false : undefined
    return { status, passed, raw: r }
  }

  saveTestLogs(buildId: string, outputDir: string) {
    const args = fillTemplate(this.cfg.commands.testingLogs, { buildId, outputDir, projectId: this.cfg.crt.projectId, jobId: this.cfg.crt.jobId })
    return run(this.bin, args, { allowFail: true })
  }
}
