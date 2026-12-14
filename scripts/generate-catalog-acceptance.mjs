// Turn the A/B/C/D catalog design table into a measured acceptance index.
// A/B/C come from the deterministic evaluator fixtures; D comes from the
// personal-copy/edit/reopen path shared by all 54 modules.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const acceptance = resolve(process.argv[2] || join(repo, '..', 'docs', 'reports', '01-适配与验收',
  'acceptance-0.9.95-plan3-20261214'))
const templatePath = resolve(process.argv[3] || join(repo, '..', 'docs', 'reports', '02-体检与评估',
  'Saker-0.9.95-dsh-0.3.0', '模块验收记录模板.csv'))
const latest = JSON.parse(readFileSync(join(repo, 'dist', 'releases', 'LATEST.json'), 'utf8'))
mkdirSync(acceptance, { recursive: true })

const stub = join(repo, 'scripts', 'test-stub-register.mjs')
const stubUrl = pathToFileURL(stub).href
const suites = [
  'test-catalog-asset-discovery.mjs',
  'test-catalog-batch2.mjs',
  'test-catalog-batch3.mjs',
  'test-catalog-batch4.mjs',
  'test-catalog-batch5.mjs',
  'test-catalog-component-review.mjs',
  'test-catalog-evidence-chain.mjs',
]
const combined = []
const sourceFor = new Map()
const passed = new Set()
for (const suite of suites) {
  const result = spawnSync(process.execPath, ['--import', stubUrl, join(repo, 'scripts', suite)], {
    cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  })
  combined.push('===== ' + suite + ' =====\n' + (result.stdout || '') + (result.stderr || ''))
  for (const match of (result.stdout || '').matchAll(/^\s*ok\s+(U\d+-[ABCD])(?:\s|$)/gm)) {
    const id = match[1]
    if (passed.has(id)) continue
    passed.add(id)
    sourceFor.set(id, suite)
  }
  if (result.status !== 0) throw new Error(suite + ' failed: ' + (result.stderr || result.stdout))
}
const personal = spawnSync(process.execPath, ['--import', stubUrl, join(repo, 'scripts', 'test-module-personalization.mjs')], {
  cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
})
combined.push('===== test-module-personalization.mjs =====\n' + (personal.stdout || '') + (personal.stderr || ''))
if (personal.status !== 0) throw new Error('module personalization test failed: ' + (personal.stderr || personal.stdout))
const copy = spawnSync(process.execPath, ['--import', stubUrl, join(repo, 'scripts', 'test-plan3-r1-r3.mjs')], {
  cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
})
combined.push('===== test-plan3-r1-r3.mjs =====\n' + (copy.stdout || '') + (copy.stderr || ''))
if (copy.status !== 0) throw new Error('module copy test failed: ' + (copy.stderr || copy.stdout))
const parameters = spawnSync(process.execPath, ['--import', stubUrl, join(repo, 'scripts', 'test-catalog-personal-parameters.mjs')], {
  cwd: repo, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
})
combined.push('===== test-catalog-personal-parameters.mjs =====\n' + (parameters.stdout || '') + (parameters.stderr || ''))
if (parameters.status !== 0) throw new Error('personal parameter test failed: ' + (parameters.stderr || parameters.stdout))
for (const match of (parameters.stdout || '').matchAll(/^\s*ok\s+(U\d+-D)(?:\s|$)/gm)) {
  const id = match[1]
  passed.add(id)
  sourceFor.set(id, 'test-catalog-personal-parameters.mjs')
}

const logPath = join(acceptance, 'CATALOG-ALL-CASES.log')
const logText = combined.join('\n')
writeFileSync(logPath, logText)
const logDigest = createHash('sha256').update(logText).digest('hex')

const csv = readFileSync(templatePath, 'utf8').replace(/^\uFEFF/, '')
const lines = csv.trimEnd().split(/\r?\n/)
const header = lines[0]
const rows = lines.slice(1).map(line => {
  const cells = []
  let current = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"' && line[i + 1] === '"') { current += '"'; i += 1; continue }
    if (ch === '"') { quoted = !quoted; continue }
    if (ch === ',' && !quoted) { cells.push(current); current = ''; continue }
    current += ch
  }
  cells.push(current)
  return cells
}).filter(cells => cells.length >= 5 && cells[0])

const output = []
const index = []
for (const cells of rows) {
  const [id, moduleId, name, criteria] = cells
  const isD = /-D$/.test(id)
  const status = passed.has(id) ? 'PASS' : 'NOT_RUN'
  const evidence = (sourceFor.get(id) || '') + '; CATALOG-ALL-CASES.log'
  const recovery = status === 'PASS' ? ''
    : '重新运行 scripts/' + (sourceFor.get(id) || (isD ? 'test-catalog-personal-parameters.mjs' : 'test-catalog-*.mjs'))
  output.push([id, moduleId, name, criteria, status, latest.buildId, evidence,
    status === 'PASS' ? '' : '未取得同构建实测结果', recovery])
  index.push({
    id, moduleId, name, criteria, status,
    buildId: latest.buildId,
    environment: 'Node ' + process.versions.node + '; isolated SQLite; local fixtures; no external target',
    inputFixture: isD ? 'personal-copy/parameter-change/recompute/reopen/old-version path' : 'scripts/' + (sourceFor.get(id) || ''),
    expected: criteria,
    actual: status === 'PASS' ? 'observed by the named assertion'
      : 'not run',
    assertion: (sourceFor.get(id) || '') + '#' + id,
    evidence: { path: evidence, logSha256: logDigest },
    recovery,
  })
}

const escape = value => '"' + String(value ?? '').replaceAll('"', '""') + '"'
const outHeader = ['用例', '模块ID', '名称', '操作与判据', '状态', '候选构建', '实测与证据', '缺项与恢复条件', '恢复命令']
writeFileSync(join(acceptance, '模块用例验收.csv'), '\uFEFF' + [outHeader, ...output].map(row => row.map(escape).join(',')).join('\r\n') + '\r\n')
const summary = index.reduce((acc, row) => { acc[row.status] = (acc[row.status] || 0) + 1; return acc }, {})
writeFileSync(join(acceptance, '模块用例验收.json'), JSON.stringify({
  schema: 'saker.catalog-acceptance/1',
  generatedAt: new Date().toISOString(),
  buildId: latest.buildId,
  version: latest.version,
  zipSha256: latest.zipSha256,
  template: relative(repo, templatePath).replaceAll('\\', '/'),
  evidenceLog: { path: relative(repo, logPath).replaceAll('\\', '/'), sha256: logDigest },
  summary,
  rows: index,
}, null, 2) + '\n')
console.log(JSON.stringify({ buildId: latest.buildId, summary, rows: index.length }))
if (summary.NOT_RUN) process.exitCode = 1
