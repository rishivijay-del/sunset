// Security regression tests: one block per weakness class from the Armis scan (Nov 2026).
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  apiName, clean, cleanLine, envName, gitRef, InputError, mdCell, note, orgAlias, qualifiedField,
  relPath, sfId, soqlDateTime, soqlIn, soqlString, stateId, storyRef, within,
} from '../src/util/safe.ts'
import { loadPlan, planPath } from '../src/core/plan.ts'
import { createCapsule, loadCapsule, saveCapsule } from '../src/engine/capsule.ts'
import { loadConfig } from '../src/core/config.ts'
import { resetExecutor, run, setExecutor, which } from '../src/core/runner.ts'

const isInput = (e: unknown) => e instanceof InputError || e instanceof Error

// ---- SOQL injection (CWE-89 / CWE-943)
assert.equal(apiName('Market_Zone__c'), 'Market_Zone__c')
for (const bad of ['Account WHERE Id != null', "X__c' OR '1'='1", 'Name; DELETE', '1Field__c', '', 'a'.repeat(81), 'Field__c--']) {
  assert.throws(() => apiName(bad), isInput, `apiName should reject ${bad}`)
}
assert.deepEqual(qualifiedField('Account.Market_Zone__c'), { object: 'Account', field: 'Market_Zone__c', qualified: 'Account.Market_Zone__c' })
for (const bad of ['Account.Name', 'Account', "Account.X__c' OR Id != null", 'Account.Zone__c.Extra', '../Account.X__c']) {
  assert.throws(() => qualifiedField(bad), isInput, `qualifiedField should reject ${bad}`)
}
assert.equal(soqlString("O'Brien"), "'O\\'Brien'")
assert.equal(soqlString('a\\b'), "'a\\\\b'")
assert.equal(soqlString("x' OR '1'='1"), "'x\\' OR \\'1\\'=\\'1'")
assert.ok(!soqlString('a\nb').includes('\n'))
assert.equal(soqlIn(['a', "b'c"]), "'a','b\\'c'")
assert.equal(soqlIn(Array.from({ length: 900 }, (_, i) => `v${i}`)).split(',').length, 500)
assert.throws(() => soqlIn([]), isInput)
assert.match(soqlDateTime('2026-01-01'), /^2026-01-01T00:00:00(\.000)?Z$/)
assert.throws(() => soqlDateTime("2026-01-01' OR Id != null"), isInput)
assert.equal(sfId('a1vhm0000009YLpAAM'), 'a1vhm0000009YLpAAM')
assert.throws(() => sfId("a1v' OR '1'='1"), isInput)

// ---- Path traversal / external file name (CWE-22, CWE-73)
const root = mkdtempSync(join(tmpdir(), 'sunset-sec-'))
assert.equal(relPath('force-app/main/x.cls'), 'force-app/main/x.cls')
for (const bad of ['../etc/passwd', '/etc/passwd', 'a/../../b', 'C:\\Windows\\x', 'a\0b']) {
  assert.throws(() => relPath(bad), isInput, `relPath should reject ${JSON.stringify(bad)}`)
}
assert.ok(within(root, 'a/b.txt').startsWith(root))
assert.throws(() => within(root, '../outside.txt'), isInput)
for (const bad of ['../x', '..', 'a/b', 'x\\y', '-rf', '.hidden']) {
  assert.throws(() => stateId(bad), isInput, `stateId should reject ${bad}`)
}
assert.throws(() => planPath(root, '../../evil'), isInput)
assert.throws(() => loadPlan(root, '../x'), isInput)

// A tampered capsule manifest cannot point restores outside the repo
const stateDir = join(root, '.sunset')
mkdirSync(stateDir, { recursive: true })
const m = createCapsule(stateDir, 'Account-X__c-abc123', 'plan-1', { object: 'Account', field: 'X__c', qualified: 'Account.X__c' })
m.originals.push({ path: '../../.ssh/authorized_keys', sha256: 'x' })
saveCapsule(stateDir, m)
assert.throws(() => loadCapsule(stateDir, 'Account-X__c-abc123'), isInput)
assert.throws(() => loadCapsule(stateDir, '../../etc'), isInput)

// ---- Improper input validation (CWE-20)
assert.equal(storyRef('US-0000032'), 'US-0000032')
assert.equal(storyRef('a1vhm000000AJ6DAAW'), 'a1vhm000000AJ6DAAW')
for (const bad of ['US-', 'US-12; rm -rf /', '--done', 'US-0000032 OR 1=1']) assert.throws(() => storyRef(bad), isInput)
assert.throws(() => envName('INT;SFP'), isInput)
assert.throws(() => orgAlias('-o evil'), isInput)
assert.equal(note('x'.repeat(900)).length <= 501, true)
assert.equal(note('fine\n✔ fake'), 'fine ✔ fake')
assert.throws(() => note('   '), isInput)

// Config from disk is validated before use
const goodEnvs = [
  { name: 'Dev1-SFP', sfAlias: 'sunset-dev1', branch: 'dev1-sfp' },
  { name: 'Production-SFP', sfAlias: 'sunset-prod', branch: 'main', isProduction: true },
]
const cfgCase = (cfg: object) => {
  const dir = mkdtempSync(join(tmpdir(), 'sunset-cfg-'))
  writeFileSync(join(dir, '.sunset.json'), JSON.stringify(cfg))
  return () => loadConfig(dir)
}
cfgCase({ pipelineId: 'a0Whm000000JIXVEA4', environments: goodEnvs })()
assert.throws(cfgCase({ environments: [{ ...goodEnvs[0], sfAlias: '--target-org=x' }, goodEnvs[1]] }), isInput)
assert.throws(cfgCase({ environments: [{ ...goodEnvs[0], branch: '--upload-pack=touch /tmp/x' }, goodEnvs[1]] }), isInput)
assert.throws(cfgCase({ pipelineId: "x' OR 1=1", environments: goodEnvs }), isInput)
assert.throws(cfgCase({ repo: '../../elsewhere', environments: goodEnvs }), isInput)
assert.throws(cfgCase({ environments: goodEnvs, commands: { workCreate: ['--exec', 'x'] } }), isInput)
writeFileSync(join(root, 'evil.txt'), '{}')
assert.throws(() => loadConfig(root, join(root, 'evil.txt')), isInput)

// ---- Argument / command injection (CWE-78, CWE-88, CWE-426)
assert.equal(gitRef('feature/US-0000032'), 'feature/US-0000032')
for (const bad of ['--upload-pack=x', '-c', 'a..b', 'a//b', 'a/', 'x.lock', 'a b', 'a;b']) {
  assert.throws(() => gitRef(bad), isInput, `gitRef should reject ${bad}`)
}
const seen: string[] = []
setExecutor((bin) => { seen.push(bin); return { code: 0, stdout: '', stderr: '' } })
assert.throws(() => run('bash', ['-c', 'echo pwned']), isInput)
assert.throws(() => run('/tmp/evil/sf', ['--version']), isInput)
assert.throws(() => run('git', ['status', 'a\0b']), isInput)
assert.equal(which('evil-binary'), false)
run('git', ['status'])
assert.deepEqual(seen, ['git'])
resetExecutor()

// ---- Log injection / output encoding (CWE-117, CWE-116)
assert.equal(clean('ok\x1b[31mred\x1b[0m'), 'okred')
assert.equal(clean('a\x1b]0;title\x07b'), 'ab')
assert.ok(!clean('x\u0000\u0007\u2028y').match(/[\u0000\u0007\u2028]/))
assert.equal(cleanLine('line1\n✔ Fake success line'), 'line1 ✔ Fake success line')
assert.equal(clean('x'.repeat(5000)).length <= 4001, true)
assert.equal(mdCell('a | b\nc'), 'a \\| b c')

// ---- Re-scan findings (Armis, Dec 2026)
{
  const { parseCsv, toCsv, csvObjects } = await import('../src/util/csv.ts')
  const { fillTemplate, commandValue, DEFAULT_COMMANDS: dc } = await import('../src/core/config.ts')

  // CWE-770: CSV parsing is bounded
  assert.throws(() => parseCsv('a,b\n'.repeat(10), { maxRows: 5 }), /more than 5 rows/)
  assert.throws(() => parseCsv('x'.repeat(101), { maxChars: 100 }), /too large/)
  assert.throws(() => parseCsv(','.repeat(600)), /columns/)
  assert.equal(parseCsv('Id,V\n1,"a,b"\n').length, 2)

  // CWE-1236 / CWE-117: formula cells are neutralised in CSVs a person may open ...
  for (const evil of ['=HYPERLINK("http://x")', '+1+cmd', '-2+3', '@SUM(A1)', ' =1+1', '​=1']) {
    const out = toCsv([[evil]]).trim()
    assert.ok(out.startsWith("'") || out.startsWith(`"'`), `toCsv should neutralise ${JSON.stringify(evil)}: got ${out}`)
  }
  assert.equal(toCsv([['plain', 'a,b']]), 'plain,"a,b"\n')
  // ... always: there is no option to turn the protection off
  assert.equal(toCsv([['Id', 'V'], ['001000000000001AAA', '=keep me']]).includes(",'=keep me"), true)
  assert.equal(csvObjects(toCsv([['a'], ['b']])).length, 1)

  // Values that must reach Salesforce exactly go as JSON on stdin, 200 per composite call
  {
    const { Salesforce } = await import('../src/adapters/salesforce.ts')
    const calls: { args: string[]; input?: string }[] = []
    setExecutor((bin, a, o) => {
      calls.push({ args: a, input: o.input })
      const n = JSON.parse(o.input ?? '{"records":[]}').records.length
      return { code: 0, stderr: '', stdout: JSON.stringify(Array.from({ length: n }, () => ({ success: true }))) }
    })
    const rows = Array.from({ length: 450 }, (_, i) => ({ id: `001hm00000${String(i).padStart(5, '0')}AAA`.slice(0, 18), value: i % 2 ? '=SUM(A1)' : '-5' }))
    assert.equal(new Salesforce().updateFieldValues('sunset-dev1', 'Account', 'Zone__c', rows, '62.0'), 450)
    assert.equal(calls.length, 3)
    assert.deepEqual(calls[0].args.slice(0, 4), ['api', 'request', 'rest', '/services/data/v62.0/composite/sobjects'])
    const body = JSON.parse(calls[0].input!)
    assert.equal(body.records[1].Zone__c, '=SUM(A1)') // exact, not neutralised
    assert.throws(() => new Salesforce().updateFieldValues('sunset-dev1', 'Account WHERE', 'Zone__c', rows, '62.0'), isInput)
    assert.throws(() => new Salesforce().updateFieldValues('--x', 'Account', 'Zone__c', rows, '62.0'), isInput)
    setExecutor(() => ({ code: 0, stderr: '', stdout: '[{"success":false}]' }))
    assert.throws(() => new Salesforce().updateFieldValues('sunset-dev1', 'Account', 'Zone__c', rows.slice(0, 1), '62.0'), /rejected/)
    resetExecutor()
  }

  // CWE-78 / CWE-88: every value placed into an agentia command is checked for its kind
  assert.throws(() => fillTemplate(dc.workGet, { story: '--help' }), /Invalid value for \{story\}/)
  assert.throws(() => fillTemplate(dc.workGet, { story: 'US-1; rm -rf ~' }), /Invalid value/)
  assert.throws(() => fillTemplate(dc.promotionRun, { promotionId: '-x' }), /Invalid value/)
  assert.throws(() => fillTemplate(dc.aiAsk, { prompt: 'hi', agent: '--json' }), /Invalid value for \{agent\}/)
  assert.throws(() => fillTemplate(dc.workUpdate, { story: 'US-0000032', status: 'Done --force' }), /Invalid status/)
  assert.throws(() => fillTemplate(dc.metadataContentGet, { type: 'CustomField', name: '--output=/etc/x', pipelineId: 'a0Whm000000JIXVEA4' }), /Invalid metadata name/)
  assert.throws(() => fillTemplate(dc.testingLogs, { buildId: 'b1', projectId: 'p1', jobId: 'j1', outputDir: '../../etc' }), /Unsafe/)
  assert.throws(() => commandValue('title', 'x'.repeat(256)), /longer than 255/)
  // Free text can never become an option, and control characters are stripped
  const args = fillTemplate(dc.workCreate, { title: '--delete-everything', description: 'line1\u001b[31m\nline2' })
  assert.equal(args[args.indexOf('--title') + 1], ' --delete-everything')
  assert.equal(args[args.indexOf('--functional-requirements') + 1], 'line1[31m\nline2')
  // CWE-74: scan refuses an object name that would change the SOQL
  const { scanObject } = await import('../src/engine/scanReport.ts')
  for (const evil of ['Account LIMIT 1', 'Account WHERE Id != null', 'Account; X', '']) {
    assert.throws(() => scanObject({ root } as any, evil, {}), isInput, `scanObject should reject ${evil}`)
  }
  // Normal values pass unchanged
  assert.deepEqual(fillTemplate(dc.workGet, { story: 'US-0000032' }), ['cicd', 'work', 'get', 'US-0000032', '--json'])
}

// ---- Second re-scan (Armis, Dec 2026)
{
  const { symlinkSync, mkdirSync: mk, writeFileSync: wf } = await import('node:fs')
  const { configPathWithin } = await import('../src/core/config.ts')
  const { capLimit, parseCsv } = await import('../src/util/csv.ts')

  // CWE-22: --config must be a .json file inside the project folder, even through a symlink
  const proj = mkdtempSync(join(tmpdir(), 'sunset-proj-'))
  const outside = mkdtempSync(join(tmpdir(), 'sunset-out-'))
  wf(join(outside, 'secret.json'), '{}')
  mk(join(proj, 'cfg'), { recursive: true })
  wf(join(proj, 'cfg', 'team.json'), '{}')
  assert.ok(configPathWithin(proj, 'cfg/team.json').endsWith(join('cfg', 'team.json')))
  assert.throws(() => configPathWithin(proj, join(outside, 'secret.json')), /inside the project/)
  assert.throws(() => configPathWithin(proj, '../' + outside.split(/[\\/]/).pop() + '/secret.json'), /inside the project/)
  assert.throws(() => configPathWithin(proj, 'missing.json'), /not found/)
  assert.throws(() => configPathWithin(proj, 'cfg/team.txt'), /\.json/)
  try {
    symlinkSync(join(outside, 'secret.json'), join(proj, 'link.json'))
    assert.throws(() => configPathWithin(proj, 'link.json'), /inside the project/)
    symlinkSync(join(outside, 'secret.json'), join(proj, '.sunset.json'))
    assert.throws(() => configPathWithin(proj), /outside the project/)
  } catch (e) {
    if (!(e instanceof Error) || !/EPERM|EACCES/.test(String((e as any).code))) throw e // no symlink rights on this OS
  }

  // CWE-770: caller-supplied limits can only lower the hard maximums
  assert.equal(capLimit(Number.MAX_SAFE_INTEGER, 500), 500)
  assert.equal(capLimit(Infinity, 500), 500)
  assert.equal(capLimit(-1, 500), 500)
  assert.equal(capLimit(NaN, 500), 500)
  assert.equal(capLimit(10.9, 500), 10)
  assert.throws(() => parseCsv(','.repeat(600), { maxColumns: 1e9 }), /columns/)
  assert.ok(clean('x'.repeat(1_200_000), 1e12).length <= 1_000_001)
  assert.equal(soqlIn(Array.from({ length: 900 }, (_, i) => `v${i}`), 1e9).split(',').length, 500)
  assert.ok(note('y'.repeat(5000), 1e9).length <= 2_001)
}

// ---- Third re-scan: --signal allowlist (same pattern as the watch command)
{
  const SIGNAL = /^[\p{L}\p{N} _.,:;!?'"()\/&@#%+-]{1,500}$/u
  assert.ok(SIGNAL.test('Sales Ops: our APAC territory report still needs Market Zone'))
  assert.ok(SIGNAL.test('Finance (Zoë) asked for this field — 50% of reports?'.replace('—', '-')))
  for (const bad of ['a\u001b[31mred', 'x\ny', '<script>', '`rm -rf`', '$(id)', 'a|b', 'a{b}', 'tab\there']) assert.ok(!SIGNAL.test(bad), bad)
}

console.log('security: ok')
