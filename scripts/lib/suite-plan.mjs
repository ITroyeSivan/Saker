import { spawnSync as nodeSpawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

function canonicalPart(value) {
  const text = String(value ?? '')
  const absolute = text && !text.startsWith('-') && (/^[a-zA-Z]:[\\/]/.test(text) || text.startsWith('file:'))
    ? text
    : text
  const normalized = absolute
    .replace(/^file:\/\//i, 'file://')
    .replaceAll('\\', '/')
    .replace(/\/+/g, '/')
  return text.startsWith('-') ? normalized : normalized.toLowerCase()
}

export function suiteExecutionKey(entry) {
  const cwd = resolve(entry?.options?.cwd || entry?.cwd || process.cwd())
  return JSON.stringify({
    command: canonicalPart(entry?.command || entry?.options?.command || ''),
    args: (entry?.args || []).map((value) => canonicalPart(value)),
    cwd: canonicalPart(cwd),
    environmentVariant: String(entry?.environmentVariant || entry?.options?.envVariant || 'default').trim().toLowerCase(),
  })
}

export function auditSuitePlan(plan, required = []) {
  const entries = Array.isArray(plan) ? plan : []
  const names = entries.map((entry) => String(entry?.name || '').trim())
  const duplicates = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))]
  const keys = entries.map((entry) => suiteExecutionKey(entry))
  const duplicateKeys = [...new Set(keys.filter((key, index) => keys.indexOf(key) !== index))]
  const present = new Set(names)
  const missing = (Array.isArray(required) ? required : [])
    .map((name) => String(name || '').trim())
    .filter((name) => name && !present.has(name))
  const empty = entries
    .filter((entry) => !String(entry?.name || '').trim()
      || !String(entry?.runner || '').trim()
      || !Number.isInteger(entry?.minAssertions)
      || entry.minAssertions < 1)
    .map((entry, index) => String(entry?.name || `#${index + 1}`))
  const missingFiles = entries
    .filter((entry) => String(entry?.runner || '').trim() && !existsSync(entry.runner))
    .map((entry) => String(entry.name || entry.runner))
  return { duplicates, duplicateKeys, missing, empty, missingFiles }
}

function parseCounts(result) {
  const lines = `${result.stdout || ''}${result.stderr || ''}`.split(/\r?\n/)
  return {
    lines,
    nOk: lines.filter((line) => /^\s*(?:ok|✔)\s/.test(line)).length,
    nFail: lines.filter((line) => /^\s*(?:FAIL|✖)\s/.test(line)).length,
    nSkip: lines.filter((line) => /^\s*skip\s/i.test(line)).length,
  }
}

export function runSuitePlan(plan, {
  required = plan.map((entry) => entry.name),
  spawnSync = nodeSpawnSync,
  log = console.log,
} = {}) {
  const inventory = auditSuitePlan(plan, required)
  const blockers = inventory.duplicates.length + inventory.duplicateKeys.length
    + inventory.missing.length + inventory.empty.length + inventory.missingFiles.length
  if (blockers > 0) {
    if (inventory.duplicates.length) log(`FAIL duplicate suite name: ${inventory.duplicates.join(', ')}`)
    if (inventory.duplicateKeys.length) log(`FAIL duplicate execution key: ${inventory.duplicateKeys.join(' | ')}`)
    if (inventory.missing.length) log(`FAIL required suites missing: ${inventory.missing.join(', ')}`)
    if (inventory.empty.length) log(`FAIL suites without assertion declarations: ${inventory.empty.join(', ')}`)
    if (inventory.missingFiles.length) log(`FAIL suite runners missing: ${inventory.missingFiles.join(', ')}`)
    return {
      blocked: true, launches: 0, suites: [], suiteRuns: [], failures: [], flakySuites: [],
      ok: 0, fail: 1, skip: 0, inventory,
    }
  }
  log(`ok   suite preflight (${plan.length} unique execution keys)`)

  const suites = []
  const suiteRuns = []
  const failures = []
  let ok = 0
  let fail = 0
  let skip = 0
  for (const entry of plan) {
    const result = spawnSync(entry.command, entry.args, entry.options)
    suiteRuns.push({ command: entry.command, args: entry.args, options: entry.options })
    const { lines, nOk, nFail, nSkip } = parseCounts(result)
    const failed = result.status !== 0 || nFail > 0 || nOk < entry.minAssertions
    ok += nOk
    skip += nSkip
    fail += failed && nFail === 0 ? 1 : nFail
    const suite = { name: entry.name, nOk, nFail: failed && nFail === 0 ? 1 : nFail, nSkip, status: failed ? (result.status || 1) : 0 }
    suites.push(suite)
    if (failed) {
      failures.push({ name: entry.name, nFail: suite.nFail, status: result.status })
      for (const line of lines) if (/^\s*(?:FAIL|✖)\s/.test(line)) log(`   [${entry.name}] ${line.trim()}`)
      if (nFail === 0) {
        const tail = lines.filter((line) => line.trim()).slice(-12).join('\n')
        if (tail) log(`   [${entry.name}] ${result.status === 0 ? 'no assertions' : `exit=${result.status}`}\n${tail}`)
      }
    }
    log(`${suite.status === 0 ? 'PASS' : 'FAIL'} ${entry.name.padEnd(26)} ok=${nOk} fail=${suite.nFail} skip=${nSkip}`)
  }

  const flakySuites = []
  if (failures.length && suiteRuns.length === suites.length) {
    const remainingFailures = []
    for (const failure of failures) {
      const index = suites.findIndex((suite) => suite.name === failure.name)
      const run = index >= 0 ? suiteRuns[index] : null
      if (!run) {
        remainingFailures.push(failure)
        continue
      }
      spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { windowsHide: true })
      const result = spawnSync(run.command, run.args, run.options)
      const { lines, nOk, nFail, nSkip } = parseCounts(result)
      if (result.status === 0 && nFail === 0 && nOk >= plan[index].minAssertions) {
        const suite = suites[index]
        ok += nOk - suite.nOk
        skip += nSkip - suite.nSkip
        fail += (nFail || 0) - suite.nFail
        suite.nOk = nOk
        suite.nFail = 0
        suite.nSkip = nSkip
        suite.status = 0
        suite.flaky = true
        flakySuites.push(failure.name)
        log(`RETRY-PASS ${failure.name}（首轮失败，隔离复跑通过；首轮失败行保留在上方）`)
      } else {
        remainingFailures.push(failure)
        log(`RETRY-FAIL ${failure.name}`)
        for (const line of lines) if (/^\s*(?:FAIL|✖)\s/.test(line)) log(`   [${failure.name} retry] ${line.trim()}`)
      }
    }
    failures.length = 0
    failures.push(...remainingFailures)
  } else if (failures.length) {
    log(`RETRY skipped: suite/run alignment ${suites.length}/${suiteRuns.length}`)
  }
  return {
    blocked: false, launches: suites.length, suites, suiteRuns, failures, flakySuites,
    ok, fail: fail + failures.filter((failure) => failure.nFail === 0).length, skip, inventory,
  }
}
