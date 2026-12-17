// run-all-tests.mjs — 跑遍所有插件的 test/run.mjs，按行首 ok / FAIL / skip 汇总。
import { readdirSync, existsSync, readFileSync, statSync, rmSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import './test-home-isolation.mjs'
import { createSakerSuitePlan, requiredSuitesFor } from './lib/suite-registry.mjs'
import { runSuitePlan } from './lib/suite-plan.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ownedTempRoot = resolve(root, '..', '_ref', 'tmp')
const preexistingTempNames = new Set(existsSync(ownedTempRoot) ? readdirSync(ownedTempRoot) : [])
const plan = createSakerSuitePlan({ root, nodeExecutable: process.execPath })
const required = requiredSuitesFor(root)
const result = runSuitePlan(plan, { required })
if (result.blocked) {
  process.exit(1)
}

const { suites, suiteRuns, failures, flakySuites, ok, fail, skip } = result
const suiteNames = new Set(suites.map((suite) => suite.name))
const alignmentError = suites.length !== suiteRuns.length || suiteNames.size !== suites.length
const completenessError = suites.length !== required.length || required.some((name) => !suiteNames.has(name))
if (alignmentError) {
  const message = `FAIL suite/run alignment ${suites.length}/${suiteRuns.length}; unique=${suiteNames.size}`
  console.log(message)
  failures.push({ name: 'suite-alignment', nFail: 1, status: 1 })
}
if (completenessError) {
  const missing = required.filter((name) => !suiteNames.has(name))
  console.log(`FAIL required suite results incomplete: ${missing.join(', ') || `${suites.length} != ${required.length}`}`)
  failures.push({ name: 'suite-completeness', nFail: 1, status: 1 })
}

// 测试进程的隔离 home 会留下残留。所有套件跑完后按显式前缀清理并报告释放量。
const TEST_SCRATCH_PREFIXES = [
  'saker-test-home-', 'saker-store-legacy-', 'ctf-board-', 'rb-acc-',
  'scan-gov-', 'trace-vault-', 'wsm-lib-', 'dsh-prodsub-', 'smoke-ws-',
  'desktop-node-home-', 'smoke-home-', 'rpc-ws-',
  'desktop-contract-home-', 'revcheck-contract-tools-',
  'echo-browser-',
  'store-down-migration-', 'revcheck-store-down-migration-',
  'store-corruption-',
  'saker-path-read-',
  'saker-retest-',
  'saker-write-fail-', 'revcheck-write-failure-',
  'saker-concurrent-fault-', 'revcheck-concurrent-fault-',
  'saker-child-fault-', 'revcheck-child-fault-',
  'saker-desktop-backup-',
  'saker-http-conflict-',
  'saker-path-guard-',
  'saker-task-ui-', 'saker-workspace-ui-',
  'saker-suite-preflight-', 'saker-release-binding-',
]
let sweptHomes = 0
let sweptBytes = 0
const sweptByPrefix = new Map()
try {
  const testTempRoot = resolve(root, '..', '_ref', 'tmp')
  for (const entry of readdirSync(testTempRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    if (preexistingTempNames.has(entry.name)) continue
    const prefix = TEST_SCRATCH_PREFIXES.find((candidate) => entry.name.startsWith(candidate))
    if (prefix === undefined) continue
    const directory = join(testTempRoot, entry.name)
    try {
      const size = (() => {
        let total = 0
        for (const file of (function walk(dir) {
          const out = []
          for (const item of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, item.name)
            if (item.isDirectory()) out.push(...walk(full))
            else out.push(full)
          }
          return out
        })(directory)) {
          try { total += statSync(file).size } catch { /* 文件已消失 */ }
        }
        return total
      })()
      rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      sweptHomes += 1
      sweptBytes += size
      const bucket = sweptByPrefix.get(prefix) ?? { count: 0, bytes: 0 }
      bucket.count += 1
      bucket.bytes += size
      sweptByPrefix.set(prefix, bucket)
    } catch { /* 被占用或已消失，跳过 */ }
  }
} catch { /* 临时区不存在时忽略 */ }
if (sweptHomes) {
  console.log(`cleaned ${sweptHomes} leftover test home(s), ${(sweptBytes / 1024 / 1024).toFixed(1)} MB`)
  const worst = [...sweptByPrefix.entries()].sort((a, b) => b[1].bytes - a[1].bytes)
  for (const [prefix, bucket] of worst.slice(0, 5)) {
    console.log(`   ${prefix}* × ${bucket.count} = ${(bucket.bytes / 1024 / 1024).toFixed(1)} MB`)
  }
}

try {
  const repoRef = join(root, '_ref')
  if (existsSync(repoRef)) {
    const files = (function walk(dir) {
      const out = []
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, item.name)
        if (item.isDirectory()) out.push(...walk(full))
        else out.push(full)
      }
      return out
    })(repoRef)
    if (files.length === 0) {
      rmSync(repoRef, { recursive: true, force: true })
      console.log('cleaned empty repo _ref/ (would break the release content check)')
    }
  }
} catch { /* 不存在或被占用时忽略 */ }

try {
  const retired = JSON.parse(readFileSync(join(root, 'scripts', 'retired', 'REGISTRY.json'), 'utf8')).tests || []
  for (const item of retired) {
    console.log(`RETIRED ${String(item.suite).padEnd(26)} replacement=${item.replacement || 'none'} · ${item.reason}`)
  }
} catch (error) {
  console.log('RETIRED registry unavailable: ' + String(error && error.message || error))
}
console.log(`\n总计 ${suites.length} 次执行 · ${suiteNames.size} 个唯一套件 · ${ok} ok / ${fail} fail / ${skip} skip · ${retiredCount()} retired`)
if (flakySuites.length) console.log('首轮失败、隔离复跑通过（FLAKY，环境抖动）：' + flakySuites.join(', '))
if (failures.length) console.log('失败套件：' + failures.map((failure) => failure.name).join(', '))
if (alignmentError || completenessError) fail += 1
process.exit(fail || failures.length ? 1 : 0)

function retiredCount() {
  try {
    return (JSON.parse(readFileSync(join(root, 'scripts', 'retired', 'REGISTRY.json'), 'utf8')).tests || []).length
  } catch {
    return 0
  }
}
