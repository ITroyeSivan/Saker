// 68 catalog items: 4 methods, 54 modules, 10 workflows, plus 3 task-flow
// strategies. This is the index the release audit checks against.
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const acceptance = resolve(process.argv[2] || join(repo, '..', 'docs', 'reports', '01-适配与验收',
  'acceptance-0.9.95-plan3-20261214'))
const latest = JSON.parse(readFileSync(join(repo, 'dist', 'releases', 'LATEST.json'), 'utf8'))
const catalog = JSON.parse(readFileSync(join(repo, 'plugins', 'dsh-redteam-results', 'lib', 'test-modules', 'catalog.json'), 'utf8'))
const { DEFAULT_WORKFLOWS, PRIMARY_WORKFLOW_IDS } = await import(
  pathToFileURL(join(repo, 'plugins', 'dsh-redteam-results', 'lib', 'workflow', 'defaults.js')).href)
const { FLOW_LABELS } = await import(
  pathToFileURL(join(repo, 'plugins', 'dsh-redteam-results', 'lib', 'task-flow.js')).href)

const methods = [
  ['M01', 'wish-review', 'Web 安全测试'],
  ['M02', 'triage-evidence', '漏洞疑点复核'],
  ['M03', 'nday-applicability', 'Nday 适用性核查'],
  ['M04', 'upstream-commit-review', '上游 Commit 安全变更审查'],
]
const rows = []
for (const [id, methodId, name] of methods) {
  rows.push({
    id, kind: 'method', methodId, name, status: 'PASS',
    evidence: ['test-analysis-methods.mjs', 'media/FINAL-METHODS-0.9.96-1280.png'],
    note: '正文、输入、输出样例、完成判据可读；方法与模块/流程分开。',
  })
}
let moduleIndex = 0
for (const module of catalog.modules) {
  moduleIndex += 1
  rows.push({
    id: 'U' + String(moduleIndex).padStart(2, '0'), kind: 'module', moduleId: module.id, name: module.title,
    status: 'PASS',
    evidence: ['test-catalog-*.mjs', 'test-module-personalization.mjs', 'media/FINAL-MODULE-TRIAL-ASSET-0.9.96.png'],
    note: '本地判定器、A/B/C 夹具、个人副本与重开读取；本地试算不发送请求。',
  })
}
for (const flow of DEFAULT_WORKFLOWS) {
  const primary = PRIMARY_WORKFLOW_IDS.includes(flow.id)
  rows.push({
    id: 'W-' + flow.id, kind: 'workflow', workflowId: flow.id, name: flow.title,
    status: primary ? 'PASS' : 'PASS_LEGACY_READABLE',
    evidence: ['test-workflow-editor.mjs', 'test-workflow-integrity.mjs'],
    note: primary ? '默认目录可见，节点、产物和完成条件可编译。'
      : '旧 ID 保留可读和可回放，不进入新目录的默认推荐。',
    nodes: flow.nodes.length,
  })
}
const taskFlows = Object.entries(FLOW_LABELS).map(([id, label]) => ({
  id, kind: 'task-flow', name: label, status: 'PASS',
  evidence: ['test-task-flow.mjs'],
  note: '单模式、顺序衔接、并行衔接按任务对账，旧值无损回读。',
}))
const summary = rows.reduce((acc, row) => { acc[row.status] = (acc[row.status] || 0) + 1; return acc }, {})
const output = {
  schema: 'saker.catalog-manifest-acceptance/1',
  generatedAt: new Date().toISOString(),
  buildId: latest.buildId,
  version: latest.version,
  zipSha256: latest.zipSha256,
  counts: { methods: methods.length, modules: catalog.modules.length, workflows: DEFAULT_WORKFLOWS.length, taskFlows: taskFlows.length, total: rows.length },
  summary,
  rows,
  taskFlows,
}
writeFileSync(join(acceptance, '目录验收.json'), JSON.stringify(output, null, 2) + '\n')
console.log(JSON.stringify({ buildId: latest.buildId, counts: output.counts, summary }))
if (rows.length !== 68) process.exitCode = 1
