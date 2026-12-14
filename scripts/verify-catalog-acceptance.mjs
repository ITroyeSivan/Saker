import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const acceptance = resolve(process.argv[2] || join(repo, '..', 'docs', 'reports', '01-适配与验收',
  'acceptance-0.9.95-plan3-20261214'))
const index = JSON.parse(readFileSync(join(acceptance, '模块用例验收.json'), 'utf8'))
const latest = JSON.parse(readFileSync(join(repo, 'dist', 'releases', 'LATEST.json'), 'utf8'))
const problems = []
if (index.buildId !== latest.buildId) problems.push(`build mismatch: ${index.buildId} != ${latest.buildId}`)
if (!Array.isArray(index.rows) || index.rows.length !== 216) problems.push(`expected 216 rows, got ${index.rows?.length}`)
const ids = new Set()
const modules = new Map()
const statusCounts = {}
for (const row of index.rows || []) {
  if (ids.has(row.id)) problems.push('duplicate id: ' + row.id)
  ids.add(row.id)
  const [caseModule, variant] = String(row.id).split('-')
  if (!/^U\d\d$/.test(caseModule) || !['A', 'B', 'C', 'D'].includes(variant)) problems.push('bad id: ' + row.id)
  if (row.moduleId !== row.moduleId.trim()) problems.push('bad module id: ' + row.id)
  if (variant !== 'D' && row.status !== 'PASS') problems.push(`not passed: ${row.id} (${row.status})`)
  if (variant === 'D' && !['PASS', 'PARTIAL'].includes(row.status)) problems.push(`D not tested: ${row.id} (${row.status})`)
  statusCounts[row.status] = (statusCounts[row.status] || 0) + 1
  if (!row.evidence?.path) problems.push('no evidence: ' + row.id)
  if (!modules.has(caseModule)) modules.set(caseModule, [])
  modules.get(caseModule).push(variant)
}
for (let i = 1; i <= 54; i += 1) {
  const moduleId = 'U' + String(i).padStart(2, '0')
  if (!modules.has(moduleId)) problems.push('missing module: ' + moduleId)
}
for (const [moduleId, variants] of modules) {
  if (variants.sort().join('') !== 'ABCD') problems.push(`module ${moduleId} variants: ${variants.join('')}`)
}
if (index.evidenceLog?.path) {
  const logPath = resolve(repo, index.evidenceLog.path)
  if (!existsSync(logPath)) problems.push('evidence log missing: ' + logPath)
  else {
    const digest = createHash('sha256').update(readFileSync(logPath)).digest('hex')
    if (digest !== index.evidenceLog.sha256) problems.push('evidence log digest mismatch')
  }
}
if (problems.length) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log(`catalog acceptance verified: ${index.rows.length} cases, 54 modules, build ${index.buildId}, ${JSON.stringify(statusCounts)}`)
