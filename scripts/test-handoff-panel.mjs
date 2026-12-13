import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'plugins', 'dsh-redteam-results', 'lib', 'client.js'), 'utf8')
const start = source.indexOf('function SakerHandoffPanel(')
const end = source.indexOf('function SakerRootsTable(', start)
assert(start >= 0 && end > start, 'handoff panel must exist')

function render(props) {
  const sandbox = {
    h: (type, props, ...children) => ({ type, props: props || {}, children }),
    SakerInspectorLoading: props => ({ type: 'loading', props: props || {}, children: [props?.label || ''] }),
    SakerInspectorError: props => ({ type: 'error', props: props || {}, children: [props?.message || ''] }),
    wbBusinessLabel: value => value || '未知',
    wbRootTitle: root => root?.title || root?.targetSummary || '未命名任务',
    wbEvidenceQualityLabel: value => value || '未知',
  }
  runInNewContext(source.slice(start, end) + '; this.component = SakerHandoffPanel', sandbox)
  return JSON.stringify(sandbox.component(props))
}

let failed = 0
async function test(name, fn) {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

await test('handoff loading, failure, stale, truncation and owner-unknown states are visible', () => {
  const task = { root: { title: 'fixture task', businessState: 'completed' }, overview: { gaps: [] }, roles: { instances: [] } }
  assert(render({ state: { loading: true }, task }).includes('正在生成报告预览'))
  assert(render({ state: { error: '读取失败' }, task }).includes('报告预览读取失败'))
  const stale = render({ state: { stale: true, data: { files: ['delivery/findings.md'], preview: '正文' } }, task })
  assert(stale.includes('当前预览的下载已禁用'))
  assert(stale.includes('刷新预览'))
  const truncated = render({ state: { data: {
    files: ['delivery/findings.md'], preview: '中文摘要', previewTruncated: true,
    checkedCount: 0, ordinaryReports: 0,
  } }, task })
  assert(truncated.includes('预览只展示前 120,000 字符'))
  assert(truncated.includes('未记录负责人'))
  const blocked = render({ state: { data: {
    files: ['delivery/findings.md'], preview: '阻断任务摘要', checkedCount: 2, ordinaryReports: 0,
    gaps: [{ endpoint: 'https://blocked.invalid/api', missing: ['请求原件'] }],
  } }, task: { root: { title: 'blocked task', businessState: 'blocked' }, overview: { gaps: [{ endpoint: 'https://blocked.invalid/api', missing: ['请求原件'] }] }, roles: { instances: [] } } })
  assert(blocked.includes('https://blocked.invalid/api'))
  assert(blocked.includes('请求原件'))
  const ended = render({ state: { data: { files: [], preview: '', checkedCount: 0, ordinaryReports: 0, gaps: [] } },
    task: { root: { title: 'finished task', businessState: 'completed' }, overview: { gaps: [] }, roles: { instances: [] } } })
  assert(ended.includes('预览完成'))
  assert(!ended.includes('继续运行'))
})

console.log(failed ? failed + ' handoff panel checks failed' : 'handoff panel checks passed')
process.exitCode = failed ? 1 : 0
