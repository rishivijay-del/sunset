import { Args, Flags } from '@oclif/core'
import { Salesforce } from '../../adapters/salesforce.js'
import { envByName, prodEnv } from '../../core/config.js'
import { scanObject } from '../../engine/scanReport.js'
import { apiName, intInRange, cleanLine, envName } from '../../util/safe.js'
import { color, icon, table } from '../../util/index.js'
import { SunsetCommand } from '../../util/command.js'

export default class Scan extends SunsetCommand {
  static override description = "Rank an object's custom fields by how safe they are to retire"
  static override examples = ['<%= config.bin %> sunset scan Account', '<%= config.bin %> sunset scan Account --org PROD --limit 20']
  static override args = { object: Args.string({ description: 'Object API name, e.g. Account', required: true }) }
  static override flags = {
    org: Flags.string({ description: 'Environment to measure fill rates in (default: none, repo only). Use "prod" for production.' }),
    limit: Flags.integer({ description: 'Show only the top N candidates' }),
    json: Flags.boolean({ default: false }),
  }

  async run() {
    const { args, flags } = await this.parse(Scan)
    const cfg = this.init0(flags)
    // Validate raw arguments before they reach any helper (CWE-20).
    if (typeof args.object !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(args.object)) this.error(`Invalid object name: ${cleanLine(args.object, 80)}`)
    if (flags.org !== undefined && !/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/.test(flags.org)) this.error(`Invalid --org: ${cleanLine(flags.org, 60)}`)
    if (flags.limit !== undefined && (!Number.isInteger(flags.limit) || flags.limit < 1 || flags.limit > 1000)) this.error('--limit must be 1 to 1000')
    const object = apiName(args.object, 'object name')
    const env = flags.org ? (flags.org.toLowerCase() === 'prod' ? prodEnv(cfg) : envByName(cfg, envName(flags.org))) : undefined
    const res = scanObject(cfg, object, { sf: env ? new Salesforce() : undefined, env, limit: flags.limit })
    if (flags.json) return this.log(JSON.stringify(res, null, 2))
    this.log(`\n${color.bold(`${icon.sun}  Sunset scan ${object}`)}: ${res.totalCustomFields} custom fields in repo, limit ${cfg.fieldLimit} (headroom ${res.headroom})\n`)
    const rows = res.candidates.map((c) => [String(c.score), c.field, c.type ?? '', c.fillRatePct === undefined ? '—' : `${c.fillRatePct.toFixed(1)}%`, c.reason])
    this.log(table(rows, ['Safety', 'Field', 'Type', 'Filled', 'Why']))
    const easy = res.candidates.filter((c) => c.score >= 80).length
    this.log(`\n${color.green(`${easy} field(s) look safe to retire first.`)} Investigate one: ${color.cyan(`agentia sunset investigate ${object}.<Field__c>`)}`)
  }
}
