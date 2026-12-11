import { Args, Flags } from '@oclif/core'
import { loadPlan } from '../../core/plan.js'
import { stateId, storyRef, cleanLine } from '../../util/safe.js'
import { runRestore } from '../../engine/phases.js'
import { color, icon } from '../../util/index.js'
import { SunsetCommand } from '../../util/command.js'

export default class Restore extends SunsetCommand {
  static override description = 'Undo a retirement from its capsule: definition, every removed reference, and the data'
  static override args = { plan: Args.string({ required: true }) }
  static override flags = {
    'data-only': Flags.boolean({ description: 'Only reload data (e.g. after undeleting the field in Setup)', default: false }),
    story: Flags.string({ description: 'Use this existing user story for the restore instead of creating one' }),
    'no-commit': Flags.boolean({ description: 'Restore files locally only', default: false }),
    yes: Flags.boolean({ default: false }),
    confirm: Flags.string({ description: 'Confirmation phrase for production steps' }),
  }

  async run() {
    const { args, flags } = await this.parse(Restore)
    const cfg = this.init0(flags)
    // Validate the raw argument before it reaches any helper (CWE-20).
    if (flags.story !== undefined && !/^(?:US-\d{1,10}|[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?)$/i.test(flags.story)) this.error(`Invalid --story: ${cleanLine(flags.story, 40)}`)
    // A confirmation phrase is words like "PROMOTE US-0000032 TO Production-SFP": letters, digits, spaces and _ . -
    if (flags.confirm !== undefined && !/^[A-Za-z0-9 _.-]{1,200}$/.test(flags.confirm)) this.error('--confirm may only contain letters, digits, spaces and _ . - (up to 200 characters)')
    if (typeof args.plan !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(args.plan) || args.plan.includes('..')) this.error(`Invalid plan id: ${cleanLine(args.plan, 80)}`)
    const plan = loadPlan(cfg.stateDir, stateId(args.plan))
    this.log(`\n${color.bold(`${icon.sun}  Restoring ${plan.targets.map((t) => t.qualified).join(', ')}`)}\n`)
    await runRestore(this.deps(), plan, { dataOnly: flags['data-only'], storyName: flags.story ? storyRef(flags.story) : undefined, noCommit: flags['no-commit'], yes: flags.yes, confirm: flags.confirm?.slice(0, 200) })
    this.log(color.green(`\n${icon.ok} Restore finished.`))
  }
}
