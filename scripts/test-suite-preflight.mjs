import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { auditSuitePlan, runSuitePlan, suiteExecutionKey } from './lib/suite-plan.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const workspace = resolve(repo, '..')
const tempRoot = join(workspace, '_ref', 'tmp')
mkdirSync(tempRoot, { recursive: true })
const fixture = mkdtempSync(join(tempRoot, 'saker-suite-preflight-'))
const marker = join(fixture, 'launches.txt')
const runner = join(fixture, 'fixture-runner.mjs')
writeFileSync(runner, [
  `import { appendFileSync } from 'node:fs'`,
  `appendFileSync(${JSON.stringify(marker)}, 'launched\\n')`,
  `console.log('ok   fixture suite ran')`,
].join('\n'))

function entry(name = 'fixture-suite') {
  return {
    name,
    runner,
    command: process.execPath,
    args: [runner],
    options: { cwd: fixture, encoding: 'utf8', windowsHide: true },
    environmentVariant: 'fixture',
    minAssertions: 1,
  }
}

function launches() {
  return existsSync(marker) ? readFileSync(marker, 'utf8').split(/\r?\n/).filter(Boolean) : []
}

function resetMarker() {
  rmSync(marker, { force: true })
}

let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}: ${error.stack || error.message}`)
  }
}

try {
  await test('positive control launches the isolated fixture exactly once', () => {
    resetMarker()
    const result = runSuitePlan([entry()], { log: () => {} })
    assert.equal(result.blocked, false)
    assert.equal(result.launches, 1)
    assert.deepEqual(launches(), ['launched'])
  })

  await test('duplicate suite registration launches zero suites', () => {
    resetMarker()
    const logs = []
    const result = runSuitePlan([entry('duplicate'), entry('duplicate')], { log: (line) => logs.push(line) })
    assert.equal(result.blocked, true)
    assert.equal(result.launches, 0)
    assert.deepEqual(launches(), [])
    assert.ok(logs.some((line) => line.includes('FAIL duplicate suite name: duplicate')))
    assert.ok(logs.some((line) => line.includes('FAIL duplicate execution key:')))
  })

  await test('duplicate execution key with different display names launches zero suites', () => {
    resetMarker()
    const logs = []
    const result = runSuitePlan([entry('fixture-a'), entry('fixture-b')], { log: (line) => logs.push(line) })
    assert.equal(result.blocked, true)
    assert.equal(result.launches, 0)
    assert.deepEqual(launches(), [])
    assert.equal(suiteExecutionKey(entry('fixture-a')), suiteExecutionKey(entry('fixture-b')))
    assert.ok(logs.some((line) => line.includes('FAIL duplicate execution key:')))
  })

  await test('missing required declaration launches zero suites', () => {
    resetMarker()
    const logs = []
    const result = runSuitePlan([entry('fixture-a')], {
      required: ['fixture-a', 'missing-suite'],
      log: (line) => logs.push(line),
    })
    assert.equal(result.blocked, true)
    assert.equal(result.launches, 0)
    assert.deepEqual(launches(), [])
    assert.ok(logs.some((line) => line.includes('FAIL required suites missing: missing-suite')))
  })

  await test('empty assertion declaration launches zero suites', () => {
    resetMarker()
    const broken = { ...entry('fixture-empty'), minAssertions: 0 }
    const logs = []
    const result = runSuitePlan([broken], { log: (line) => logs.push(line) })
    assert.equal(result.blocked, true)
    assert.equal(result.launches, 0)
    assert.deepEqual(launches(), [])
    assert.ok(logs.some((line) => line.includes('FAIL suites without assertion declarations: fixture-empty')))
  })

  await test('missing runner file launches zero suites', () => {
    resetMarker()
    const broken = { ...entry('fixture-missing-file'), runner: join(fixture, 'does-not-exist.mjs') }
    const logs = []
    const result = runSuitePlan([broken], { log: (line) => logs.push(line) })
    assert.equal(result.blocked, true)
    assert.equal(result.launches, 0)
    assert.deepEqual(launches(), [])
    assert.ok(logs.some((line) => line.includes('FAIL suite runners missing: fixture-missing-file')))
  })

  await test('real suite registry is a unique, complete preflight plan', async () => {
    const { createSakerSuitePlan, requiredSuitesFor } = await import('./lib/suite-registry.mjs')
    const plan = createSakerSuitePlan({ root: repo, nodeExecutable: process.execPath })
    const inventory = auditSuitePlan(plan, requiredSuitesFor(repo))
    assert.deepEqual(inventory, { duplicates: [], duplicateKeys: [], missing: [], empty: [], missingFiles: [] })
  })
} finally {
  rmSync(fixture, { recursive: true, force: true })
}

if (failed) process.exitCode = 1
