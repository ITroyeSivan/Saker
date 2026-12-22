import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const source = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
const patched = source
  .replace('__SAKER_ICONS__', 'function ChatIcon(){ return null; }')
  .replace('var SAKER_WB_CSS = __SAKER_WB_CSS__;', 'var SAKER_WB_CSS = "";')
  .replace('var SAKER_DESIGN_CSS = __SAKER_DESIGN_CSS__;', 'var SAKER_DESIGN_CSS = "";')
  .replace('function api(endpoint, payload) {', 'function api(endpoint, payload) { return globalThis.__TestApi(endpoint, payload);')
  .replace('module.exports = { name:', 'globalThis.__FindingUi = { SakerFindingsTable, SakerOverviewSeveritySummary, SakerFindingInspector, SakerFindingDetail, mdReport, mdTable, mdOverview, jsonReport, htmlReport, sakerFindingDisplayTitle, sakerFindingSeverityLabel, sakerFindingReviewLabel, maskSecrets }; module.exports = { name:')

class Hooks {
  constructor() { this.cells = []; this.cursor = 0; this.pending = []; }
  useState(initial) {
    const index = this.cursor++
    if (!(index in this.cells)) this.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
    return [this.cells[index].value, next => {
      this.cells[index].value = typeof next === 'function' ? next(this.cells[index].value) : next
    }]
  }
  useRef(initial) {
    const index = this.cursor++
    if (!(index in this.cells)) this.cells[index] = { ref: { current: initial } }
    return this.cells[index].ref
  }
  useEffect(effect, deps) {
    const index = this.cursor++
    const previous = this.cells[index]
    const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length
      || deps.some((value, i) => !Object.is(value, previous.deps[i]))
    if (!changed) return
    this.pending.push(() => {
      if (previous && typeof previous.cleanup === 'function') previous.cleanup()
      const cleanup = effect()
      this.cells[index] = { deps: deps ? deps.slice() : null, cleanup: typeof cleanup === 'function' ? cleanup : null }
    })
  }
  useCallback(fn) { return fn }
  render(component, props) {
    this.cursor = 0; this.pending = []
    const tree = component(props)
    const effects = this.pending; this.pending = []
    for (const run of effects) run()
    return tree
  }
  unmount() { for (const cell of this.cells) if (cell && typeof cell.cleanup === 'function') cell.cleanup() }
}

let activeHooks = null
const ReactStub = {
  Component: class {},
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) }),
  useState: (...args) => activeHooks.useState(...args),
  useRef: (...args) => activeHooks.useRef(...args),
  useEffect: (...args) => activeHooks.useEffect(...args),
  useCallback: (...args) => activeHooks.useCallback(...args),
}
const listeners = new Map()
const windowStub = {
  innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 0,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  addEventListener(type, handler) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(handler) },
  removeEventListener(type, handler) { listeners.get(type)?.delete(handler) },
  dispatchEvent(event) { for (const handler of listeners.get(event.type) || []) handler(event); return true },
  getComputedStyle: () => ({ overflowY: 'visible' }),
  __ModuleLoader__: { load(spec) { globalThis.__Factory = spec.factory } },
}
const documentStub = {
  visibilityState: 'visible', addEventListener() {}, removeEventListener() {},
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
}
const sandbox = {
  console, JSON, Date, Math, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, Symbol,
  setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: id => clearTimeout(id),
  window: windowStub, document: documentStub, localStorage: windowStub.localStorage,
  CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
  React: ReactStub, navigator: { clipboard: { writeText: async () => {} } },
  scopeContextFor: async () => ({}),
}
vm.createContext(sandbox)
vm.runInContext(patched, sandbox, { filename: 'saker-finding-presentation-ui.js' })
const factory = globalThis.__Factory
factory(name => { if (name === 'react') return ReactStub; throw new Error('unexpected module ' + name) })
const Ui = sandbox.__FindingUi
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve() }
const nodes = (node, out = []) => {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) nodes(child, out)
  return out
}
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : node && typeof node === 'object' ? (node.children || []).map(textOf).join('') : ''
const mount = (component, props) => {
  const hooks = new Hooks()
  const render = () => { activeHooks = hooks; return hooks.render(component, props) }
  return { hooks, render, tree: render(), props }
}
const findButton = (tree, label) => nodes(tree).find(node => node.type === 'button' && textOf(node).trim() === label)
const findInput = (tree, aria) => nodes(tree).find(node => ['input', 'select', 'textarea'].includes(node.type) && node.props['aria-label'] === aria)

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

function presentationRow(id, overrides = {}) {
  const presentation = {
    entityKey: JSON.stringify(['saker.finding', 's1', id]),
    snapshotKey: JSON.stringify(['saker.finding', 's1', id, 's1:1', 'v1']),
    revision: 'v1', sourceKind: 'formal', recordType: 'issue',
    displayTitle: '星河学院-教务系统-成绩导出功能处存在信息泄露漏洞',
    titleState: 'confirmed', originalTitle: '原题 ' + id,
    originalSeverity: 'high', originalSeverityLabel: '高危',
    finalSeverity: 'high', finalSeverityLabel: '高危',
    reviewState: 'confirmed', reviewStateLabel: '已确认',
    referenceState: 'available', referenceLabel: '可查看', deliveryState: 'ready', deliveryLabel: '可交付',
    reasonCode: 'formal-confirmed', editable: true, ...(overrides.presentation || {}),
  }
  return {
    sessionId: 's1', findingId: id, roundId: 's1:1', revision: presentation.revision,
    updatedAt: '2026-12-22T10:20:00.000Z', title: presentation.originalTitle, severity: 'high',
    verificationState: 'verified', displayTitle: presentation.displayTitle,
    finalSeverity: presentation.finalSeverity, finalSeverityLabel: presentation.finalSeverityLabel,
    originalSeverity: presentation.originalSeverity, originalSeverityLabel: presentation.originalSeverityLabel,
    reviewState: presentation.reviewState,
    reviewStateLabel: presentation.reviewStateLabel, sourceKind: presentation.sourceKind,
    recordType: presentation.recordType, titleState: presentation.titleState,
    referenceState: presentation.referenceState, referenceLabel: presentation.referenceLabel,
    deliveryState: presentation.deliveryState, deliveryLabel: presentation.deliveryLabel,
    presentation, ...(overrides.row || {}),
  }
}

await test('findings table renders one canonical title, formal grade, main state and honest evidence action', () => {
  let selected = 0, opened = 0
  const rows = [
    presentationRow('pending-1', { presentation: { displayTitle: '星河学院-教务系统-成绩导出功能处疑似存在信息泄露问题',
      originalTitle: '示例学院', titleState: 'unconfirmed', finalSeverity: null, finalSeverityLabel: '未定级',
      reviewState: 'review', reviewStateLabel: '待复核', referenceState: 'missing', referenceLabel: '缺引用',
      deliveryState: 'incomplete', deliveryLabel: '待补齐', reasonCode: 'no-formal-review' }, row: { title: '示例学院', verificationState: 'verified' } }),
    presentationRow('confirmed-1', { row: { title: '原题 confirmed-1', severity: 'medium' } }),
    presentationRow('excluded-1', { presentation: { displayTitle: '星河学院-教务系统-成绩导出功能处-信息泄露',
      finalSeverity: null, finalSeverityLabel: '—', reviewState: 'excluded', reviewStateLabel: '已排除',
      referenceState: 'none', referenceLabel: '无原件', deliveryState: 'unknown', deliveryLabel: '待计算',
      reasonCode: 'disposition-excluded' }, row: { severity: 'critical' } }),
  ]
  const table = sentinelTable(rows, (id, owner, round) => { selected += 1 }, (row) => { opened += 1 })
  function sentinelTable(data, onSelect, onOpenOriginal) {
    activeHooks = new Hooks()
    return Ui.SakerFindingsTable({ rows: data, showRoot: true, rootLabel: () => '教务项目', onSelect, onOpenOriginal })
  }
  const text = textOf(table)
  assert(text.includes('星河学院-教务系统-成绩导出功能处疑似存在信息泄露问题'))
  assert(text.includes('星河学院-教务系统-成绩导出功能处存在信息泄露漏洞'))
  assert(text.includes('未定级'))
  assert(text.includes('待复核'))
  assert(text.includes('已确认'))
  assert(text.includes('已排除'))
  assert(text.includes('—'))
  assert(!text.includes('原判断已验证'), 'raw verification must not be shown as a formal verdict')
  const rowsDom = nodes(table).filter(node => node.type === 'tr' && node.props['data-saker-row'])
  assert.equal(rowsDom.length, 3)
  assert(rowsDom[0].props['data-saker-snapshot-key'].includes('pending-1'))
  rowsDom[0].props.onClick({ target: rowsDom[0], currentTarget: rowsDom[0], stopPropagation() {} })
  assert.equal(selected, 1)
  rowsDom[0].props.onKeyDown({ key: 'Enter', target: rowsDom[0], currentTarget: rowsDom[0], preventDefault() {}, stopPropagation() {} })
  assert.equal(selected, 2)
  const buttons = nodes(rowsDom[0]).filter(node => node.type === 'button')
  const evidenceButtons = nodes(table).filter(node => node.type === 'button' && (textOf(node).includes('依据') || textOf(node).includes('查看依据')))
  assert.equal(evidenceButtons.length, 3)
  assert.equal(evidenceButtons[0].props.disabled, true, 'missing reference is not clickable')
  assert.equal(evidenceButtons[1].props.disabled, false)
  evidenceButtons[1].props.onClick({ stopPropagation() {} })
  assert.equal(opened, 1)
  assert.equal(selected, 2, 'evidence button does not also open row')
  evidenceButtons[1].props.onKeyDown({ key: ' ', stopPropagation() {} })
  assert.equal(opened, 1)
})

await test('overview severity summary and state chips drill with formal source and complete filters', () => {
  const calls = []
  const tree = Ui.SakerOverviewSeveritySummary({
    verifiedGroups: [{ severity: 'critical', total: 0 }, { severity: 'high', total: 2 }, { severity: 'medium', total: 1 },
      { severity: 'low', total: 0 }, { severity: 'none', total: 1 }],
    reviewSummary: { states: { review: 3, 'needs-grade': 1, unknown: 1, excluded: 1, fixed: 1 } },
    onOpenFindings: conditions => calls.push(conditions),
  })
  const text = textOf(tree)
  assert(text.includes('已确认（正式）'))
  assert(text.includes('仅正式来源'))
  const high = nodes(tree).find(node => node.type === 'button' && node.props['aria-label'] === '已确认 高危 2 条')
  assert(high)
  high.props.onClick()
  assert.equal(JSON.stringify(calls[0]), JSON.stringify({ source: 'formal', recordType: 'issue', reviewState: 'confirmed', severity: 'high' }))
  const reviewButton = nodes(tree).find(node => node.type === 'button' && node.props['data-review-state'] === 'review')
  reviewButton.props.onClick()
  assert.equal(JSON.stringify(calls[1]), JSON.stringify({ source: 'formal', recordType: 'issue', reviewState: 'review' }))
})

await test('finding inspector edits canonical name with live preview and appends formal review without preselecting medium', async () => {
  const data = presentationRow('inspector-1', { presentation: { displayTitle: '星河学院-教务系统-成绩导出功能处存在信息泄露漏洞',
    originalTitle: '原始标题', finalSeverity: null, finalSeverityLabel: '未定级', reviewState: 'review', reviewStateLabel: '待复核',
    titleState: 'confirmed', reasonCode: 'no-formal-review', deliveryState: 'incomplete', deliveryLabel: '待补齐' },
  row: { findingRevision: 'finding-rev-1', basisDigest: 'basis-1', nameLatest: { nameSeq: 1, name: { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } },
    formalReview: null, formalHistory: [], reviewHistory: [], reviewHead: null, reviewHeadNote: '', note: { body: '', revision: 0 },
    evidenceRefs: [], evidenceReferences: [], verificationBasis: [], receipts: [], receiptTotal: 0, retests: [], summary: '',
    description: '', target: 'https://fixture.example', updatedAt: '2026-12-22T10:20:00.000Z' } })
  let savedName = null, savedFormal = null
  const props = {
    selected: { id: 'inspector-1', rootId: 's1' }, state: { data }, tab: 'summary',
    onRetry() {}, onClose() {}, onTab() {},
    onSaveName: async payload => { savedName = payload; return { ok: true, idempotent: false } },
    onSaveFormalReview: async payload => { savedFormal = payload; return { ok: true, idempotent: false } },
  }
  const page = mount(Ui.SakerFindingInspector, props)
  let tree = page.render()
  let text = textOf(tree)
  assert(text.includes('星河学院-教务系统-成绩导出功能处存在信息泄露漏洞'))
  assert(text.includes('正式等级：未定级'))
  assert(text.includes('原判：高危'))
  assert(text.includes('编辑名称'))
  findButton(tree, '编辑名称').props.onClick()
  tree = page.render()
  let entity = findInput(tree, '单位名称')
  assert(entity)
  entity.props.onChange({ target: { value: '新单位' } })
  tree = page.render()
  assert(textOf(tree).includes('新单位-教务系统-成绩导出功能处疑似存在信息泄露问题'))
  findButton(tree, '保存名称').props.onClick()
  await flush(10)
  tree = page.render()
  assert(savedName && savedName.name.entity === '新单位' && savedName.expectedNameRevision === 1)
  assert(savedName.requestId && savedName.requestId.length >= 8)
  assert(textOf(tree).includes('名称已保存'))

  findButton(tree, '人工正式定级与历史').props.onClick()
  props.tab = 'history'
  tree = page.render()
  text = textOf(tree)
  assert(text.includes('人工正式定级'))
  assert(text.includes('确认问题存在'))
  assert.equal(findInput(tree, '正式等级').props.value, '', 'formal severity is not preselected to medium')
  assert.equal(findInput(tree, '评级规则来源').props.value, '')
  findInput(tree, '确认问题存在').props.onChange({ target: { checked: true } })
  findInput(tree, '正式等级').props.onChange({ target: { value: 'high' } })
  findInput(tree, '评级规则来源').props.onChange({ target: { value: 'cvss-v4.0' } })
  findInput(tree, '正式评分').props.onChange({ target: { value: '7.8' } })
  findInput(tree, '人工依据说明').props.onChange({ target: { value: '人工复核确认' } })
  tree = page.render()
  findButton(tree, '保存人工结论').props.onClick()
  await flush(10)
  tree = page.render()
  assert(savedFormal && savedFormal.issueConfirmed === true && savedFormal.formalSeverity === 'high'
    && savedFormal.ratingSystem === 'cvss-v4.0' && savedFormal.ratingScore === '7.8')
  assert(savedFormal.requestId && savedFormal.requestId.length >= 8)
  assert(textOf(tree).includes('人工结论已追加保存'))
  page.hooks.unmount()
})

await test('T10 inspector keeps local draft on uncertain save and retries with the same request id', async () => {
  const data = presentationRow('inspector-lost', { presentation: { displayTitle: '星河学院-教务系统-成绩导出功能处存在信息泄露漏洞',
    originalTitle: '原始标题', finalSeverity: null, finalSeverityLabel: '未定级', reviewState: 'review', reviewStateLabel: '待复核',
    titleState: 'confirmed', reasonCode: 'no-formal-review', deliveryState: 'incomplete', deliveryLabel: '待补齐' },
  row: { findingRevision: 'finding-rev-lost', basisDigest: 'basis-lost', nameLatest: { nameSeq: 1, name: { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } },
    formalReview: null, formalHistory: [], reviewHistory: [], reviewHead: null, reviewHeadNote: '', note: { body: '', revision: 0 },
    evidenceRefs: [], evidenceReferences: [], verificationBasis: [], receipts: [], receiptTotal: 0, retests: [], summary: '',
    description: '', target: 'https://fixture.example', updatedAt: '2026-12-22T10:20:00.000Z' } })
  const nameCalls = [], formalCalls = []
  let rejectName = true, rejectFormal = true
  const props = {
    selected: { id: 'inspector-lost', rootId: 's1' }, state: { data }, tab: 'summary',
    onRetry() {}, onClose() {}, onTab() {},
    onSaveName: async payload => {
      nameCalls.push(payload)
      if (rejectName) { rejectName = false; throw new Error('连接中断：未取得保存回包') }
      return { ok: true, idempotent: true }
    },
    onSaveFormalReview: async payload => {
      formalCalls.push(payload)
      if (rejectFormal) { rejectFormal = false; throw new Error('连接中断：未取得复核回包') }
      return { ok: true, idempotent: true }
    },
  }
  const page = mount(Ui.SakerFindingInspector, props)
  let tree = page.render()
  findButton(tree, '编辑名称').props.onClick()
  tree = page.render()
  findInput(tree, '单位名称').props.onChange({ target: { value: '草稿单位' } })
  tree = page.render()
  findButton(tree, '保存名称').props.onClick()
  await flush(10)
  tree = page.render()
  assert(textOf(tree).includes('名称保存未确认：连接中断'))
  assert(!textOf(tree).includes('名称已保存；原题'))
  assert.equal(findInput(tree, '单位名称').props.value, '草稿单位', 'uncertain save keeps the local draft')
  assert.equal(findButton(tree, '保存名称').props.disabled, false)
  findButton(tree, '保存名称').props.onClick()
  await flush(10)
  tree = page.render()
  assert.equal(nameCalls.length, 2)
  assert.equal(nameCalls[1].requestId, nameCalls[0].requestId, 'retry reuses the idempotency request id')
  assert(textOf(tree).includes('已取回同一请求的名称结果'))

  findButton(tree, '人工正式定级与历史').props.onClick()
  props.tab = 'history'
  tree = page.render()
  findInput(tree, '确认问题存在').props.onChange({ target: { checked: true } })
  findInput(tree, '正式等级').props.onChange({ target: { value: 'high' } })
  findInput(tree, '评级规则来源').props.onChange({ target: { value: 'custom' } })
  findInput(tree, '人工依据说明').props.onChange({ target: { value: '保留草稿的人工复核依据' } })
  tree = page.render()
  findButton(tree, '保存人工结论').props.onClick()
  await flush(10)
  tree = page.render()
  assert(textOf(tree).includes('人工结论保存未确认：连接中断'))
  assert.equal(findInput(tree, '人工依据说明').props.value, '保留草稿的人工复核依据')
  findButton(tree, '保存人工结论').props.onClick()
  await flush(10)
  tree = page.render()
  assert.equal(formalCalls.length, 2)
  assert.equal(formalCalls[1].requestId, formalCalls[0].requestId)
  assert(textOf(tree).includes('已取回同一请求的人工结论'))
  page.hooks.unmount()
})

await test('exports keep original grade, formal grade and review state distinct and mask secrets', () => {
  const confirmed = presentationRow('export-ok', { row: { title: '<img src=x onerror=alert(1)> Authorization: Bearer SECRET', sequence: 1 } })
  confirmed.title = '<img src=x onerror=alert(1)> Authorization: Bearer SECRET'
  confirmed.seq = 1
  const report = Ui.mdReport(confirmed, 'pentest')
  assert(report.includes('星河学院-教务系统-成绩导出功能处存在信息泄露漏洞'))
  assert(report.includes('原评级：高危'))
  assert(report.includes('正式等级：高危'))
  assert(report.includes('复核状态：已确认'))
  assert(report.includes('Authorization: [已遮蔽]'))
  assert(!report.includes('SECRET'))
  assert(!report.includes('<img'))
  const pending = presentationRow('export-pending', { presentation: { displayTitle: '示例学院-系统待补-位置待补-问题类型待补',
    originalTitle: '原题', originalSeverityLabel: '中危', finalSeverity: null, finalSeverityLabel: '未定级',
    reviewState: 'review', reviewStateLabel: '待复核' }, row: { title: '原题', severity: 'medium', seq: 2 } })
  pending.seq = 2
  const table = Ui.mdTable([pending], '发现清单', 'pentest')
  assert(table.includes('原评级'))
  assert(table.includes('正式等级'))
  assert(table.includes('复核状态'))
  assert(table.includes('| 2 | 示例学院-系统待补-位置待补-问题类型待补 | 中危 | 未定级 | 待复核 |'))
  assert(!table.includes('| 中危 | 中危 |'))
  const overview = Ui.mdOverview({ targetLabel: '验收范围', version: 'r1', scope: 'root-1' }, {}, [confirmed, pending], 'pentest')
  assert(overview.includes('正式等级（仅已确认且未解决）：严重 0 / 高危 1 / 中危 0 / 低危 0 / 无 0'))
  assert(overview.includes('正式主状态：待复核 1 / 待定级 0 / 已确认 1 / 已排除 0 / 已修复 0 / 状态待核 0'))
  assert(overview.includes('星河学院-教务系统-成绩导出功能处存在信息泄露漏洞'))
  assert(!overview.includes('<img') && !overview.includes('SECRET'))
  const html = Ui.htmlReport({ targetLabel: '验收范围', version: 'r1', scope: 'root-1' }, {}, [confirmed, pending], 'pentest')
  assert(html.includes('星河学院-教务系统-成绩导出功能处存在信息泄露漏洞'))
  assert(html.includes('正式已确认 1'))
  assert(html.includes('Authorization: [已遮蔽]'))
  assert(!html.includes('SECRET'))
  assert(!html.includes('<img'))
  const parsed = JSON.parse(Ui.jsonReport({ targetLabel: '验收范围', version: 'r1', scope: 'root-1' }, {}, [confirmed, pending], 'pentest'))
  assert.equal(parsed.findings[0].title, '星河学院-教务系统-成绩导出功能处存在信息泄露漏洞')
  assert.equal(parsed.findings[0].severity, 'high')
  assert.equal(parsed.findings[0].finalSeverity, 'high')
  assert.equal(parsed.findings[0].originalSeverity, 'high')
  assert.equal(parsed.findings[0].reviewStateLabel, '已确认')
  assert(parsed.findings[0].originalTitle.includes('Authorization: [已遮蔽]'))
  assert.equal(parsed.findings[1].severity, null)
  assert.equal(parsed.findings[1].finalSeverity, null)
  assert.equal(parsed.findings[1].reviewStateLabel, '待复核')
  assert.equal(parsed.stats.formalIssues, 2)
  assert.equal(parsed.stats.states.review, 1)
  assert.equal(parsed.stats.states.confirmed, 1)
  assert.equal(parsed.stats.grades.high, 1)
  assert(!JSON.stringify(parsed).includes('SECRET'))
  assert(parsed.findings[0].originalTitle.includes('<img src=x onerror=alert(1)>'),
    'JSON keeps markup as a string value, not executable DOM')
  const detail = Ui.SakerFindingDetail({ selected: { id: 'export-ok' }, state: { data: confirmed }, onClose() {} })
  assert(textOf(detail).includes('星河学院-教务系统-成绩导出功能处存在信息泄露漏洞'))
  assert(textOf(detail).includes('正式等级：高危'))
  assert(textOf(detail).includes('原判：高危'))
  assert(!textOf(detail).includes('原判断已验证'))
})

console.log(failed ? `\n${failed} finding presentation UI checks failed` : '\nfinding presentation UI checks passed')
process.exitCode = failed ? 1 : 0
