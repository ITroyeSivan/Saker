import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { testTempRoot } from './lib/test-temp-root.mjs'

const source = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
const patched = source
  .replace('__SAKER_ICONS__', 'function ChatIcon(){ return null; }')
  .replace('var SAKER_WB_CSS = __SAKER_WB_CSS__;', 'var SAKER_WB_CSS = "";')
  .replace('var SAKER_DESIGN_CSS = __SAKER_DESIGN_CSS__;', 'var SAKER_DESIGN_CSS = "";')
  .replace('function api(endpoint, payload) {', 'function api(endpoint, payload) { return globalThis.__TestApi(endpoint, payload);')
  .replace('module.exports = { name:', 'globalThis.__FindingUi = { StatsPanel, SakerFindingsTable, SakerOverviewSeveritySummary, SakerFindingInspector, SakerFindingDetail, ModePage, mdReport, mdTable, mdOverview, jsonReport, htmlReport, sakerFindingDisplayTitle, sakerFindingSeverityLabel, sakerFindingReviewLabel, maskSecrets, rangeIso }; module.exports = { name:')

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

await test('custom date range uses local next-day exclusive boundary', () => {
  const [from, to] = Ui.rangeIso('custom', '2026-12-28', '2026-12-28')
  assert.equal(from, new Date(2026, 11, 28, 0, 0, 0, 0).toISOString())
  assert.equal(to, new Date(2026, 11, 29, 0, 0, 0, 0).toISOString())
})

await test('overview and deliverable drilldown disclose the deduped delivery unit', () => {
  assert(source.includes('可交付（去重单位）'))
  assert(source.includes('可交付数量按去重后的交付单位统计'))
  assert(source.includes('因此记录数可以多于单位数'))
})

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
  const beforeSpace = selected
  rowsDom[0].props.onKeyDown({ key: ' ', target: rowsDom[0], currentTarget: rowsDom[0], preventDefault() {}, stopPropagation() {} })
  assert.equal(selected, beforeSpace + 1, 'Space selects exactly once')
  const beforeEnter = selected
  rowsDom[0].props.onKeyDown({ key: 'Enter', target: rowsDom[0], currentTarget: rowsDom[0], preventDefault() {}, stopPropagation() {} })
  assert.equal(selected, beforeEnter + 1, 'Enter selects exactly once')
  assert.equal(opened, 1, 'row action buttons never also open the row')
})

await test('one unreadable source row stays unverified without changing other rows', () => {
  const rows = [
    presentationRow('source-ok-1'),
    presentationRow('source-ok-2'),
    presentationRow('source-failed-1', {
      presentation: {
        displayTitle: '待整理记录 · failed-1', originalTitle: '', titleState: 'empty',
        sourceKind: 'unverified', sourceReadError: 'material metadata read failure',
        finalSeverity: null, finalSeverityLabel: '状态待核',
        reviewState: 'unknown', reviewStateLabel: '状态待核',
        reasonCode: 'review-read-failed', referenceState: 'none', referenceLabel: '无原件',
        deliveryState: 'unknown', deliveryLabel: '待计算',
      },
      row: { title: '来源失败原题', sourceKind: 'unverified' },
    }),
  ]
  activeHooks = new Hooks()
  const table = Ui.SakerFindingsTable({ rows, showRoot: false })
  const trs = nodes(table).filter(node => node.type === 'tr' && node.props['data-saker-row'])
  assert.equal(trs.length, 3)
  assert.equal(trs[0].props['data-finding-source'], 'formal')
  assert.equal(trs[1].props['data-finding-source'], 'formal')
  assert.equal(trs[2].props['data-finding-source'], 'unverified')
  const text = textOf(table)
  assert(text.includes('星河学院-教务系统-成绩导出功能处存在信息泄露漏洞'))
  assert(text.includes('待整理记录 · failed-1'))
  assert(text.includes('来源待核'))
  assert(text.includes('业务记录'))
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
  const editor = nodes(tree).find(node => node.props && node.props['data-saker-name-editor'] === '1')
  assert(editor)
  editor.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = page.render()
  assert.equal(savedName, null, 'Esc closes name editor without writing')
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
  findInput(tree, '规则版本').props.onChange({ target: { value: '4.0' } })
  findInput(tree, '人工依据说明').props.onChange({ target: { value: '人工复核确认' } })
  tree = page.render()
  findButton(tree, '保存人工结论').props.onClick()
  await flush(10)
  tree = page.render()
  assert(savedFormal && savedFormal.issueConfirmed === true && savedFormal.formalSeverity === 'high'
    && savedFormal.ratingSystem === 'cvss-v4.0' && savedFormal.ratingScore === '7.8' && savedFormal.ruleVersion === '4.0')
  assert(savedFormal.requestId && savedFormal.requestId.length >= 8)
  assert(textOf(tree).includes('人工结论已追加保存'))
  page.hooks.unmount()
})

await test('T10 inspector keeps local draft and verifies by request id without replaying the write', async () => {
  const data = presentationRow('inspector-lost', { presentation: { displayTitle: '星河学院-教务系统-成绩导出功能处存在信息泄露漏洞',
    originalTitle: '原始标题', finalSeverity: null, finalSeverityLabel: '未定级', reviewState: 'review', reviewStateLabel: '待复核',
    titleState: 'confirmed', reasonCode: 'no-formal-review', deliveryState: 'incomplete', deliveryLabel: '待补齐' },
  row: { findingRevision: 'finding-rev-lost', basisDigest: 'basis-lost', nameLatest: { nameSeq: 1, name: { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } },
    formalReview: null, formalHistory: [], reviewHistory: [], reviewHead: null, reviewHeadNote: '', note: { body: '', revision: 0 },
    evidenceRefs: [], evidenceReferences: [], verificationBasis: [], receipts: [], receiptTotal: 0, retests: [], summary: '',
    description: '', target: 'https://fixture.example', updatedAt: '2026-12-22T10:20:00.000Z' } })
  const nameCalls = [], formalCalls = [], queries = []
  let rejectName = true, rejectFormal = true
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint !== 'workbench.query') throw Error('unexpected api ' + endpoint)
    queries.push(payload.kind)
    if (payload.kind === 'findings.name-request')
      return { ok: true, data: { found: true, requestId: payload.context.requestId,
        record: { nameSeq: 2, name: { entity: '草稿单位', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } } } }
    if (payload.kind === 'findings.detail')
      return { ok: true, data: { nameLatest: { nameSeq: 2 }, formalReview: { reviewSeq: 1 } } }
    if (payload.kind === 'findings.formal-review-request')
      return { ok: true, data: { found: true, requestId: payload.context.requestId,
        record: { reviewSeq: 1, decision: 'confirmed', formalSeverity: 'high' } } }
    throw Error('unexpected query ' + payload.kind)
  }
  let retryCount = 0
  const props = {
    selected: { id: 'inspector-lost', rootId: 's1' }, state: { data }, tab: 'summary',
    onRetry() {
      retryCount += 1
      props.state = { data: {
        ...data,
        nameLatest: { nameSeq: 2, name: { entity: '草稿单位', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } },
        formalReview: retryCount >= 2 ? { reviewSeq: 1, decision: 'confirmed', formalSeverity: 'high' } : data.formalReview,
      } }
    }, onClose() {}, onTab() {},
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
  assert(textOf(tree).includes('名称保存结果待核对：连接中断'))
  assert(!textOf(tree).includes('名称已保存；原题'))
  assert.equal(findInput(tree, '单位名称').props.value, '草稿单位', 'uncertain save keeps the local draft')
  assert(findButton(tree, '核对名称保存结果'))
  assert.equal(findButton(tree, '核对名称保存结果').props.disabled, false)
  findButton(tree, '核对名称保存结果').props.onClick()
  await flush(14)
  tree = page.render()
  tree = page.render()
  assert.equal(nameCalls.length, 1, 'uncertain response must not replay the write')
  assert.deepEqual(queries.slice(0, 2), ['findings.name-request', 'findings.detail'])
  assert(textOf(tree).includes('已核对同一请求记录与当前值一致，名称已保存'))

  findButton(tree, '人工正式定级与历史').props.onClick()
  props.tab = 'history'
  tree = page.render()
  findInput(tree, '确认问题存在').props.onChange({ target: { checked: true } })
  findInput(tree, '正式等级').props.onChange({ target: { value: 'high' } })
  findInput(tree, '评级规则来源').props.onChange({ target: { value: '校规甲' } })
  findInput(tree, '规则版本').props.onChange({ target: { value: '1' } })
  findInput(tree, '人工依据说明').props.onChange({ target: { value: '保留草稿的人工复核依据' } })
  tree = page.render()
  findButton(tree, '保存人工结论').props.onClick()
  await flush(10)
  tree = page.render()
  assert(textOf(tree).includes('人工结论保存结果待核对：连接中断'))
  assert.equal(findInput(tree, '人工依据说明').props.value, '保留草稿的人工复核依据')
  assert(findButton(tree, '核对人工结论结果'))
  findButton(tree, '核对人工结论结果').props.onClick()
  await flush(14)
  tree = page.render()
  tree = page.render()
  assert.equal(formalCalls.length, 1, 'uncertain response must not replay the write')
  assert.deepEqual(queries.slice(-2), ['findings.formal-review-request', 'findings.detail'])
  assert(textOf(tree).includes('已核对同一请求记录与当前值一致，人工结论已保存'))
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
  assert(table.includes('| 2 | 示例学院-系统待补-位置待补-问题类型待补 | 中危 | 未定级 | - | 待复核 |'))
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

await test('overview summary never turns an unreadable grade into an exact zero and groups mixed rating systems', () => {
  const incomplete = Ui.SakerOverviewSeveritySummary({
    verifiedGroups: [{ severity: 'critical', total: null }, { severity: 'high', total: null },
      { severity: 'medium', total: null }, { severity: 'low', total: null }, { severity: 'none', total: null }],
    reviewSummary: { sourceComplete: true, gradeComplete: false, states: { unknown: 1, confirmed: 1 } },
    complete: false, gradesCombinable: true, gradeGroups: [],
  })
  const incompleteText = textOf(incomplete)
  assert(incompleteText.includes('等级统计不完整'))
  assert(!incompleteText.includes('已确认 高危 0 条'))
  assert(!nodes(incomplete).some(node => node.props && node.props['aria-label'] === '已确认 高危 0 条'))
  const sourceFailed = Ui.SakerOverviewSeveritySummary({
    verifiedGroups: [],
    reviewSummary: { sourceComplete: false, gradeComplete: false, states: { review: 0, confirmed: 0 } },
    complete: false, gradesCombinable: true, gradeGroups: [],
  })
  assert(textOf(sourceFailed).includes('来源元数据读取失败'))
  assert(textOf(sourceFailed).includes('统计暂不可用'))
  const mixed = Ui.SakerOverviewSeveritySummary({
    verifiedGroups: [],
    reviewSummary: { sourceComplete: true, gradeComplete: true, states: { confirmed: 2, review: 0 },
      gradesCombinable: false, gradeGroups: [
        { ratingSystem: '校规甲', ruleVersion: '1', grades: { critical: 0, high: 1, medium: 0, low: 0, none: 0 } },
        { ratingSystem: 'cvss-v4.0', ruleVersion: '4.0', grades: { critical: 0, high: 1, medium: 0, low: 0, none: 0 } },
      ] },
    complete: true, gradesCombinable: false, gradeGroups: [
      { ratingSystem: '校规甲', ruleVersion: '1', grades: { critical: 0, high: 1, medium: 0, low: 0, none: 0 } },
      { ratingSystem: 'cvss-v4.0', ruleVersion: '4.0', grades: { critical: 0, high: 1, medium: 0, low: 0, none: 0 } },
    ],
  })
  const mixedText = textOf(mixed)
  assert(mixedText.includes('校规甲') && mixedText.includes('cvss-v4.0'))
  assert(mixedText.includes('不可合算'))
  assert(!mixedText.includes('已确认 高危 2 条'))
})

await test('exports mask phone/email/credentials in every format and keep a 553-char title tail', () => {
  const longTitle = '星'.repeat(547) + '信息泄露漏洞'
  const sensitive = presentationRow('sensitive-export', {
    presentation: {
      displayTitle: longTitle + ' 联系 13800138000 demo@example.org Authorization: Bearer SECRET',
      originalTitle: '联系人 13800138000 demo@example.org Authorization: Bearer SECRET',
      ratingSystem: '校规甲', ruleVersion: '1',
    },
    row: { title: '联系人 13800138000 demo@example.org Authorization: Bearer SECRET', seq: 7 },
  })
  sensitive.seq = 7
  const md = Ui.mdReport(sensitive, 'pentest')
  const table = Ui.mdTable([sensitive], '发现清单', 'pentest')
  const overview = Ui.mdOverview({ targetLabel: '范围', version: 'r1', scope: 's' }, {}, [sensitive], 'pentest')
  const html = Ui.htmlReport({ targetLabel: '范围', version: 'r1', scope: 's' }, {}, [sensitive], 'pentest')
  const json = Ui.jsonReport({ targetLabel: '范围', version: 'r1', scope: 's' }, {}, [sensitive], 'pentest')
  for (const output of [md, table, overview, html, json]) {
    assert(!output.includes('13800138000'))
    assert(!output.includes('demo@example.org'))
    assert(!output.includes('SECRET'))
  }
  for (const output of [md, table, overview, html]) assert(output.includes('信息泄露漏洞'))
  assert(table.includes(longTitle))
  const parsed = JSON.parse(json)
  assert(parsed.findings[0].title.includes('信息泄露漏洞'))
  assert(parsed.findings[0].ratingSystem === '校规甲')
  assert(parsed.findings[0].ruleVersion === '1')
})

function modePageRow(i, revision = 'v1') {
  return {
    seq: i, id: 'id-' + i, findingId: 'id-' + i, sessionId: 's1', roundId: 's1:1', revision,
    updatedAt: '2026-12-22T10:20:00.000Z', createdAt: '2026-12-22T10:20:00.000Z',
    title: '原题 ' + i, severity: 'high', status: 'pending',
    presentation: {
      findingId: 'id-' + i, sessionId: 's1', entityKey: '["saker.finding","s1","id-' + i + '"]',
      snapshotKey: '["saker.finding","s1","id-' + i + '","s1:1","' + revision + '"]',
      revision, sourceKind: 'formal', recordType: 'issue', displayTitle: '星河学院-教务系统-导出' + i + '处存在信息泄露漏洞',
      titleState: 'confirmed', originalTitle: '原题 ' + i, originalSeverity: 'high', originalSeverityLabel: '高危',
      finalSeverity: 'high', finalSeverityLabel: '高危', reviewState: 'confirmed', reviewStateLabel: '已确认',
      referenceState: 'available', referenceLabel: '可查看', deliveryState: 'ready', deliveryLabel: '可交付',
      ratingSystem: '校规甲', ruleVersion: '1', editable: true,
    },
  }
}

await test('ModePage export uses one stable snapshot, aborts partial/invalid pages and revalidates before download', async () => {
  let scenario = 'stable'
  const calls = []
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint !== 'findings.list') return { ok: true }
    calls.push(payload.pageSize === 100 ? payload.page : 'list')
    if (payload.pageSize !== 100) {
      const rows = Array.from({ length: 20 }, (_, index) => modePageRow(index + 1))
      return { ok: true, query: { revision: 'v1' }, list: { rows, total: 163, page: 1, pages: 4, pageSize: 50 },
        stats: { total: 163 }, counts: {}, meta: {} }
    }
    if (payload.page === 2 && scenario === 'throw') throw new Error('simulated second page failure')
    if (payload.page === 2 && scenario === 'error-object') return { ok: false, error: 'simulated business failure' }
    if (payload.page === 2 && scenario === 'missing-list') return { ok: true, revision: 'v1' }
    if (payload.page === 2 && scenario === 'missing-version')
      return { ok: true, list: { rows: Array.from({ length: 63 }, (_, i) => modePageRow(101 + i)), total: 163, page: 2, pages: 2 } }
    if (payload.page === 2 && scenario === 'empty-page')
      return { ok: true, revision: 'v1', list: { rows: [], total: 163, page: 2, pages: 2 } }
    if (scenario === 'duplicate' && payload.page === 2)
      return { ok: true, revision: 'v1', completeness: { sourceComplete: true, gradeComplete: true },
        list: { rows: [modePageRow(100), ...Array.from({ length: 62 }, (_, i) => modePageRow(101 + i))],
          total: 163, page: 2, pages: 2 } }
    if (scenario === 'drift' && payload.page === 2)
      return { ok: true, revision: 'v2', completeness: { sourceComplete: true, gradeComplete: true },
        list: { rows: Array.from({ length: 63 }, (_, i) => modePageRow(101 + i, 'v2')),
          total: 163, page: 2, pages: 2 } }
    if (scenario === 'revoked' && payload.page === 1) return { ok: false, error: '访问权已撤回' }
    const rows = payload.page === 1 ? Array.from({ length: 100 }, (_, i) => modePageRow(i + 1))
      : Array.from({ length: 63 }, (_, i) => modePageRow(101 + i))
    return { ok: true, revision: 'v1', completeness: { sourceComplete: true, gradeComplete: true },
      list: { rows, total: 163, page: payload.page, pages: 2 } }
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(20); page.render()
  const findAction = (tree, label) => nodes(tree).find(node =>
    textOf(node).trim() === label && node.props && typeof node.props.onClick === 'function')
  const openExport = () => {
    let tree = page.render()
    const menu = findAction(tree, '导出 ▾')
    assert(menu, 'export menu exists')
    menu.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } })
    tree = page.render()
    const pop = nodes(tree).find(node => node.props && Array.isArray(node.props.items))
    const item = pop && pop.props.items.find(entry => entry.label === '全部（表格）')
    assert(item, 'export all item exists')
    return item
  }
  openExport().onClick()
  await flush(40)
  let tree = page.render()
  assert(nodes(tree).some(node => node.props && node.props['aria-label'] === '报告预览'), 'stable export opens preview')
  let dialogText = textOf(nodes(tree).find(node => node.props && node.props['aria-label'] === '报告预览'))
  assert(dialogText.includes('信息泄露漏洞'))
  scenario = 'revoked'
  const downloadBtn = findAction(tree, '下载')
  assert(downloadBtn)
  downloadBtn.props.onClick()
  await flush(30)
  tree = page.render()
  assert(!nodes(tree).some(node => node.props && node.props['aria-label'] === '报告预览'), 'stale preview is closed')
  assert(textOf(tree).includes('预览已失效'))
  page.hooks.unmount()
  for (const bad of ['drift', 'duplicate', 'throw', 'error-object', 'missing-list', 'missing-version', 'empty-page']) {
    scenario = bad
    const p = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
    await flush(20); p.render()
    let t = p.render()
    const menu = findAction(t, '导出 ▾')
    menu.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } })
    t = p.render()
    const pop = nodes(t).find(node => node.props && Array.isArray(node.props.items))
    const item = pop && pop.props.items.find(entry => entry.label === '全部（表格）')
    assert(item, 'export all item exists')
    item.onClick()
    await flush(40)
    t = p.render()
    assert(!nodes(t).some(node => node.props && node.props['aria-label'] === '报告预览'), bad)
    assert(textOf(t).includes(bad === 'duplicate' ? '重复记录' : bad === 'drift' ? '结果版本发生变化'
      : bad === 'throw' ? 'simulated second page failure'
      : bad === 'error-object' ? 'simulated business failure' : bad === 'missing-list' ? '缺少 list.rows'
        : bad === 'missing-version' ? '缺少查询版本' : '数量异常'), bad)
    p.hooks.unmount()
  }
})

await test('ModePage non-discovery legacy export tolerates missing query revision without weakening pentest validation', async () => {
  const title = '兼容记录-code-audit-旧响应'
  const legacyRow = {
    id: 'code-audit-1', sessionId: 's1', seq: 1, mode: 'code-audit', title,
    severity: 'medium', status: 'pending', evidenceLevel: 'unknown', type: 'fixture',
    target: 'https://compat.example', summary: 'compatibility matrix synthetic row',
    description: '', poc: '', chain: '', evidence: '', fix: '', verifyNote: '',
    createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
    verifiedAt: '', sourceOrigin: 'manual', secondRating: '', secondRatingNote: '',
    proofKind: '', reproduction: '', evidenceRefs: [], baseline: '', diffEvidence: '',
    markerEcho: '', impact: '', cvss: '', retestNote: '', retestAt: '', requestPkt: '',
    responsePkt: '', snippetEntry: '', snippetSink: '', chainTracer: '', chainVerdict: '',
    cwe: '', patch: '', sampleHash: '', family: '', packer: '', iocs: '', detectionRule: '',
    timelineAt: '', entry: '', identity: '', permission: '', resource: '', auditMode: '',
  }
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'findings.list') {
      return { ok: true,
        list: { rows: payload.pageSize === 100 ? [legacyRow] : [legacyRow], total: 1, page: 1, pages: 1,
          pageSize: payload.pageSize || 50 },
        stats: { total: 1 }, counts: {}, meta: {} }
    }
    if (endpoint === 'findings.groups') {
      return { ok: true, groups: [{ target: legacyRow.target, count: 1, items: [legacyRow] }],
        stats: { total: 1 }, counts: {}, meta: {} }
    }
    return { ok: true }
  }
  const page = mount(Ui.ModePage, { mode: 'code-audit', scope: 'session', sessionId: 's1' })
  await flush(20)
  let tree = page.render()
  tree = page.render()
  assert(textOf(tree).includes(title), 'legacy non-discovery list row did not render')
  const findAction = (current, label) => nodes(current).find(node =>
    textOf(node).trim() === label && node.props && typeof node.props.onClick === 'function')
  const menu = findAction(tree, '导出 ▾')
  assert(menu, 'legacy non-discovery export menu missing')
  menu.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } })
  tree = page.render()
  const pop = nodes(tree).find(node => node.props && Array.isArray(node.props.items))
  assert(pop, 'legacy non-discovery export popup missing')
  const exportItem = pop.props.items.find(entry => entry.label === '全部（表格）' || entry.label === '清单（表格）')
  assert(exportItem, 'legacy non-discovery table export item missing')
  exportItem.onClick()
  await flush(50)
  tree = page.render()
  const preview = nodes(tree).find(node => node.props && node.props['aria-label'] === '报告预览')
  assert(preview, 'legacy non-discovery export must open preview without query.revision: ' + textOf(tree).slice(-240))
  assert(textOf(preview).includes(title), 'legacy non-discovery export preview missing its row')
  const savedCreate = documentStub.createElement
  const savedBody = documentStub.body, downloads = []
  sandbox.Blob = class { constructor(parts, options) { this.parts = parts; this.type = options?.type || '' } }
  sandbox.URL = { createObjectURL: () => 'blob:legacy-test', revokeObjectURL() {} }
  documentStub.body = { appendChild() {}, removeChild() {} }
  documentStub.createElement = () => ({ click() { downloads.push(this.download) }, remove() {}, href: '', download: '' })
  try {
    const downloadButton = findAction(preview, '下载')
    assert(downloadButton, 'legacy non-discovery preview download button missing')
    downloadButton.props.onClick()
    await flush(50)
    tree = page.render()
    assert(downloads.length === 1 && downloads[0].endsWith('.md'), 'legacy non-discovery export did not download after revalidation')
    assert(textOf(tree).includes('已重新核验权限与版本并下载'), 'legacy fallback revision failed revalidation at download')
  } finally {
    documentStub.createElement = savedCreate
    documentStub.body = savedBody
  }
  page.hooks.unmount()
})

await test('ModePage grouped view renders formal summary stats without legacy bySeverity fields', async () => {
  const rows = [modePageRow(1), modePageRow(2)]
  sandbox.__TestApi = async (endpoint) => {
    if (endpoint === 'findings.list') {
      return { ok: true, query: { revision: 'group-v1', at: '2026-12-24T00:00:00.000Z' },
        list: { rows, total: 2, page: 1, pages: 1, pageSize: 50 },
        stats: { total: 2, bySeverity: { critical: 0, high: 0, medium: 0, low: 0, none: 0 },
          byStatus: { review: 2, 'needs-grade': 0, confirmed: 0, excluded: 0, fixed: 0, unknown: 0, info: 0 } },
        counts: {}, meta: {} }
    }
    if (endpoint === 'findings.groups') {
      return { ok: true, query: { revision: 'group-v1', at: '2026-12-24T00:00:00.000Z' },
        groups: [{ target: 'https://fixture.example', count: 2, items: rows }],
        stats: { total: 2, formal: 2, states: { review: 2, 'needs-grade': 0, confirmed: 0, excluded: 0, fixed: 0, unknown: 0, info: 0 },
          grades: { critical: 0, high: 0, medium: 0, low: 0, none: 0 } } }
    }
    return { ok: true }
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(20)
  let tree = page.render()
  const groupButton = nodes(tree).find(node => textOf(node).trim() === '按目标分组' && node.props && typeof node.props.onClick === 'function')
  assert(groupButton, 'group view action exists')
  groupButton.props.onClick()
  tree = page.render()
  await flush(30)
  assert.doesNotThrow(() => { tree = page.render() }, 'grouped formal summary must render without legacy bySeverity')
  const text = textOf(tree)
  assert(text.includes('https://fixture.example') && text.includes('2 项'), 'grouped rows and count remain visible')
  page.hooks.unmount()
})

await test('StatsPanel accepts formal grouped summary without legacy bySeverity or byStatus', () => {
  const stats = {
    total: 2, formal: 2,
    states: { review: 2, 'needs-grade': 0, confirmed: 0, excluded: 0, fixed: 0, unknown: 0, info: 0 },
    grades: { critical: 0, high: 0, medium: 0, low: 0, none: 0 },
  }
  let tree
  assert.doesNotThrow(() => {
    tree = Ui.StatsPanel({ stats, mode: 'pentest', archetype: 'findings', typeLabel: '类型分布',
      severityFilter: '', statusFilter: '', onSeverity() {}, onStatus() {}, onTarget() {} })
  }, 'formal summary without legacy counters must not crash')
  const text = textOf(tree)
  assert(text.includes('待复核 2'), 'formal review state count is shown')
  assert(text.includes('严重') && text.includes('高危') && text.includes('无'), 'formal grade labels are shown')
})

await test('long titles render without truncation and copy the complete canonical text', async () => {
  const longTitle = '星'.repeat(547) + '信息泄露漏洞'
  let copied = ''
  sandbox.navigator.clipboard.writeText = async text => { copied = text }
  const row = presentationRow('long-title', { presentation: { displayTitle: longTitle, originalTitle: '原始短题' } })
  const table = Ui.SakerFindingsTable({ rows: [row], onSelect() {}, onOpenOriginal() {} })
  assert(textOf(table).includes(longTitle))
  const copy = nodes(table).find(node => node.type === 'button' && textOf(node).trim() === '复制名称')
  assert(copy)
  copy.props.onClick({ stopPropagation() {} })
  await flush(2)
  assert.equal(copied, longTitle)
  assert(copied.endsWith('信息泄露漏洞'))
})

await test('finding table CSS keeps the 719/979 card/three-column/four-column boundaries', () => {
  const css = fs.readFileSync(new URL('../src/client/styles/workbench.css', import.meta.url), 'utf8')
  assert(css.includes('@container (max-width:979px)'))
  assert(css.includes('@container (max-width:719px)'))
  assert(css.includes('col.saker-col-finding{width:58%!important}'))
  assert(css.includes('td.saker-col-updated{display:none}'))
  assert(css.includes('overflow-wrap:anywhere'))
  assert(!css.includes('text-overflow:ellipsis!important'))
})

await test('ModePage distinguishes loading, true empty, and failed refresh with stale timestamp', async () => {
  let resolveFirst
  let mode = 'pending'
  sandbox.__TestApi = async (endpoint) => {
    if (endpoint !== 'findings.list') return { ok: true }
    if (mode === 'pending') return new Promise(resolve => { resolveFirst = resolve })
    if (mode === 'error') throw new Error('simulated collection failure')
    if (mode === 'row') return { ok: true, query: { revision: 'v1', at: '2026-12-22T10:00:00.000Z' },
      list: { rows: [modePageRow(1)], total: 1, page: 1, pages: 1, pageSize: 50 }, stats: { total: 1 }, counts: {}, meta: {} }
    return { ok: true, query: { revision: 'v0', at: '2026-12-22T10:00:00.000Z' },
      list: { rows: [], total: 0, page: 1, pages: 1, pageSize: 50 }, stats: { total: 0 }, counts: {}, meta: {} }
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  let tree = page.render()
  assert(textOf(tree).includes('读取成果数据…'))
  assert(!textOf(tree).includes('共 0 条'))
  resolveFirst({ ok: true, query: { revision: 'v0', at: '2026-12-22T10:00:00.000Z' },
    list: { rows: [], total: 0, page: 1, pages: 1, pageSize: 50 }, stats: { total: 0 }, counts: {}, meta: {} })
  await flush(14)
  tree = page.render()
  assert(textOf(tree).includes('读取成果数据…') === false)
  assert(!textOf(tree).includes('共 0 条'))
  page.hooks.unmount()
  mode = 'row'
  const second = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(14)
  tree = second.render()
  assert(textOf(tree).includes('星河学院-教务系统-导出1处存在信息泄露漏洞'))
  mode = 'error'
  const search = nodes(tree).find(node => node.type === 'input' && node.props.placeholder === '搜索名称/简介/地址/CWE')
  search.props.onChange({ target: { value: '触发失败' } })
  second.render()
  await new Promise(resolve => setTimeout(resolve, 340))
  second.render()
  await flush(14)
  tree = second.render()
  assert(textOf(tree).includes('读取失败，统计暂不可用；保留上次成功数据（已过期）'))
  assert(textOf(tree).includes('上次成功'))
  assert(textOf(tree).includes('星河学院-教务系统-导出1处存在信息泄露漏洞'))
  second.hooks.unmount()
})

await test('ModePage masks credentials and contact values in request error messages', async () => {
  let fail = false
  sandbox.__TestApi = async (endpoint) => {
    if (endpoint !== 'findings.list') return { ok: true }
    if (fail) throw new Error('请求失败 Authorization: Bearer SECRET08TOKEN leak-probe-08@example.org token=APIKEY08SECRET')
    return { ok: true, query: { revision: 'v1', at: '2026-12-22T10:00:00.000Z' },
      list: { rows: [modePageRow(1)], total: 1, page: 1, pages: 1, pageSize: 50 },
      stats: { total: 1 }, counts: {}, meta: {} }
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(20)
  fail = true
  const tree = page.render()
  const search = nodes(tree).find(node => node.type === 'input' && node.props.placeholder === '搜索名称/简介/地址/CWE')
  search.props.onChange({ target: { value: '触发脱敏错误' } })
  page.render()
  await new Promise(resolve => setTimeout(resolve, 340))
  page.render()
  await flush(20)
  const text = textOf(page.render())
  assert(text.includes('读取失败'))
  assert(!text.includes('SECRET08TOKEN'))
  assert(!text.includes('leak-probe-08@example.org'))
  assert(!text.includes('APIKEY08SECRET'))
  assert(text.includes('[已遮蔽'))
  page.hooks.unmount()
})

await test('ModePage discards a late response from the previous page/filter request', async () => {
  const pending = []
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint !== 'findings.list') return { ok: true }
    if (!payload.severity) return { ok: true, query: { revision: 'init' },
      list: { rows: [modePageRow(1)], total: 1, page: 1, pages: 1, pageSize: 50 }, stats: { total: 1 }, counts: {}, meta: {} }
    return new Promise(resolve => pending.push({ severity: payload.severity, resolve }))
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(14)
  let tree = page.render()
  const selectHigh = nodes(tree).find(node => node.props && node.props['aria-label'] === '按正式等级筛选发现')
  selectHigh.props.onChange({ target: { value: 'high' } })
  tree = page.render()
  await flush(4)
  const selectLow = nodes(tree).find(node => node.props && node.props['aria-label'] === '按正式等级筛选发现')
  selectLow.props.onChange({ target: { value: 'low' } })
  tree = page.render()
  await flush(4)
  assert.equal(pending.length, 2)
  const lowRequest = pending.find(item => item.severity === 'low')
  const highRequest = pending.find(item => item.severity === 'high')
  const rowLow = modePageRow(2)
  rowLow.presentation.displayTitle = '低等级新页'
  lowRequest.resolve({ ok: true, query: { revision: 'low' },
    list: { rows: [rowLow], total: 1, page: 1, pages: 1, pageSize: 50 }, stats: { total: 1 }, counts: {}, meta: {} })
  await flush(14)
  tree = page.render()
  assert(textOf(tree).includes('低等级新页'))
  const rowHigh = modePageRow(1)
  rowHigh.presentation.displayTitle = '高等级旧回包'
  highRequest.resolve({ ok: true, query: { revision: 'high' },
    list: { rows: [rowHigh], total: 1, page: 1, pages: 1, pageSize: 50 }, stats: { total: 1 }, counts: {}, meta: {} })
  await flush(14)
  tree = page.render()
  assert(textOf(tree).includes('低等级新页'))
  assert(!textOf(tree).includes('高等级旧回包'))
  page.hooks.unmount()
})

await test('ModePage clears preview and selection on revoked access before download and ignores a late success', async () => {
  let mode = 'normal'
  let lateResolve = null
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint !== 'findings.list') return { ok: true }
    if (payload.pageSize === 100) {
      if (mode === 'revoked') return { ok: false, error: '读取权限已撤回' }
      return { ok: true, revision: 'v1', completeness: { sourceComplete: true, gradeComplete: true },
        list: { rows: [modePageRow(1)], total: 1, page: 1, pages: 1, pageSize: 100 } }
    }
    if (mode === 'late') return new Promise(resolve => { lateResolve = resolve })
    if (mode === 'revoked') throw new Error('读取权限已撤回')
    const rows = [modePageRow(1), modePageRow(2)]
    return { ok: true, query: { revision: 'v1', at: '2026-12-25T02:00:00.000Z' },
      list: { rows, total: 2, page: 1, pages: 1, pageSize: 50 }, stats: { total: 2 }, counts: {}, meta: {} }
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(20)
  let tree = page.render()
  const checkbox = nodes(tree).find(node => node.type === 'input' && node.props && node.props.type === 'checkbox')
  assert(checkbox)
  checkbox.props.onChange({ target: { checked: true } })
  tree = page.render()
  const menu = nodes(tree).find(node => textOf(node).trim() === '导出 ▾' && typeof node.props?.onClick === 'function')
  menu.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } })
  tree = page.render()
  nodes(tree).find(node => Array.isArray(node.props?.items)).props.items.find(item => item.label === '全部（表格）').onClick()
  await flush(35)
  tree = page.render()
  assert(nodes(tree).some(node => node.props?.['aria-label'] === '报告预览'))
  mode = 'late'
  const search = nodes(tree).find(node => node.type === 'input' && node.props.placeholder === '搜索名称/简介/地址/CWE')
  search.props.onChange({ target: { value: 'A' } })
  page.render()
  await new Promise(resolve => setTimeout(resolve, 340))
  page.render()
  assert(lateResolve, 'late request started')
  mode = 'revoked'
  const severity = nodes(page.render()).find(node => node.props?.['aria-label'] === '按正式等级筛选发现')
  severity.props.onChange({ target: { value: 'high' } })
  page.render()
  await flush(20)
  tree = page.render()
  assert(!nodes(tree).some(node => node.props?.['aria-label'] === '报告预览'), 'revoked lookup clears preview before click')
  assert(textOf(tree).includes('读取失败'))
  const checkedAfter = nodes(tree).filter(node => node.type === 'input' && node.props?.type === 'checkbox' && node.props.checked).length
  assert.equal(checkedAfter, 0, 'revoked lookup clears stale selection')
  lateResolve({ ok: true, query: { revision: 'late-v1' },
    list: { rows: [modePageRow(9)], total: 1, page: 1, pages: 1, pageSize: 50 }, stats: { total: 1 }, counts: {}, meta: {} })
  await flush(20)
  tree = page.render()
  assert(!nodes(tree).some(node => node.props?.['aria-label'] === '报告预览'), 'late success must not revive preview')
  assert(!textOf(tree).includes('导出9'), 'late response for the revoked view is ignored')
  page.hooks.unmount()
})

await test('07-4 actual Markdown/HTML/JSON export files parse to the same 163 records and selected subset', () => {
  const dir = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'finding-export-files-'))
  try {
    const rows = Array.from({ length: 163 }, (_, index) => {
      const id = 'EXPORT-UNIQUE-' + String(index + 1).padStart(3, '0')
      const base = presentationRow('export-' + index, { presentation: {
        displayTitle: '星河学院-教务系统-' + id + '处存在信息泄露漏洞',
        originalTitle: '原题 ' + id,
        finalSeverity: index === 1 ? null : 'high',
        finalSeverityLabel: index === 1 ? '未定级' : '高危',
        reviewState: index === 1 ? 'review' : 'confirmed',
        reviewStateLabel: index === 1 ? '待复核' : '已确认',
        ratingSystem: index === 1 ? '' : '校规甲', ruleVersion: index === 1 ? '' : '1',
      }, row: { title: '原题 ' + id, severity: index === 1 ? 'medium' : 'high', seq: index + 1,
        originalSeverity: index === 1 ? 'medium' : 'high', originalSeverityLabel: index === 1 ? '中危' : '高危' } })
      return base
    })
    const meta = { targetLabel: '导出对账范围', version: 'r1', scope: 'export-scope' }
    const md = Ui.mdTable(rows, '发现清单', 'pentest')
    const html = Ui.htmlReport(meta, {}, rows, 'pentest')
    const json = Ui.jsonReport(meta, {}, rows, 'pentest')
    const selected = [rows[0], rows[50], rows[162]]
    const selectedMd = selected.map(row => Ui.mdReport(row, 'pentest')).join('\n---\n\n')
    const mdPath = path.join(dir, 'all.md'), htmlPath = path.join(dir, 'all.html')
    const jsonPath = path.join(dir, 'all.json'), selectedPath = path.join(dir, 'selected.md')
    fs.writeFileSync(mdPath, md, 'utf8'); fs.writeFileSync(htmlPath, html, 'utf8')
    fs.writeFileSync(jsonPath, json, 'utf8'); fs.writeFileSync(selectedPath, selectedMd, 'utf8')
    const mdText = fs.readFileSync(mdPath, 'utf8')
    const mdRows = mdText.split(/\r?\n/).filter(line => /^\|\s*\d+\s*\|/.test(line))
    assert.equal(mdRows.length, 163)
    const mdKeys = mdRows.map(line => (line.split('|')[2] || '').trim())
    assert.equal(new Set(mdKeys).size, 163)
    assert(mdKeys.every(key => key.includes('EXPORT-UNIQUE-')))
    const htmlText = fs.readFileSync(htmlPath, 'utf8')
    assert.equal((htmlText.match(/<tr><td>\d+<\/td><td>星河学院-教务系统-EXPORT-UNIQUE-/g) || []).length, 163)
    assert(!htmlText.includes('undefined'), (htmlText.match(/.{0,80}undefined.{0,80}/) || [])[0])
    const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
    assert.equal(parsed.findings.length, 163)
    assert.equal(new Set(parsed.findings.map(row => row.title)).size, 163)
    assert.equal(parsed.findings[1].severity, null)
    assert.equal(parsed.findings[1].finalSeverity, null)
    assert.equal(parsed.findings[1].reviewStateLabel, '待复核')
    assert.equal(parsed.findings[1].originalSeverity, 'medium')
    assert.equal(parsed.findings[0].ratingSystem, '校规甲')
    assert.equal(parsed.findings[0].ruleVersion, '1')
    const picked = fs.readFileSync(selectedPath, 'utf8')
    assert.equal((picked.match(/^# 渗透测试漏洞报告：/gm) || []).length, 3)
    for (const marker of ['EXPORT-UNIQUE-001', 'EXPORT-UNIQUE-051', 'EXPORT-UNIQUE-163']) assert(picked.includes(marker))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

await test('06-1 StatsPanel marks incomplete grade counts and never renders an exact zero distribution', () => {
  const stats = {
    total: 3, gradeComplete: false, incomplete: true, grades: null, bySeverity: {},
    states: { review: 2, 'needs-grade': 0, confirmed: 1, excluded: 0, fixed: 0, unknown: 1, info: 0 },
    byStatus: { review: 2, 'needs-grade': 0, confirmed: 1, excluded: 0, fixed: 0, unknown: 1, info: 0 },
    summary: { gradeComplete: false, grades: null, states: { review: 2, confirmed: 1, unknown: 1 } },
  }
  const page = mount(Ui.StatsPanel, {
    stats, mode: 'pentest', archetype: 'pentest', typeLabel: '类型', severityFilter: '', statusFilter: '',
    onSeverity() {}, onStatus() {}, onTarget() {},
  })
  const text = textOf(page.tree)
  assert(/统计不完整|不完整/.test(text), 'incomplete grade stats must be visibly marked')
  assert(!/已确认\s*高危\s*0/.test(text.replace(/\s+/g, ' ')), 'incomplete grades must not be rendered as exact zeros')
  assert(text.includes('—'), 'incomplete grade cards must show an unknown marker')
})

await test('05-2 ModePage exposes native rating-system and rule-version filters and sends them', async () => {
  const calls = []
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'findings.list') {
      calls.push(payload)
      return { ok: true, query: { revision: 'v1' },
        list: { rows: [modePageRow(1)], total: 1, page: 1, pages: 1, pageSize: 50 },
        stats: { total: 1, gradeComplete: true, grades: { high: 1 }, states: { confirmed: 1 } },
        counts: {}, meta: {} }
    }
    return { ok: true }
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(20)
  let tree = page.render()
  const system = findInput(tree, '按评级制度筛选发现')
  const version = findInput(tree, '按规则版本筛选发现')
  assert(system, 'rating system filter control is missing')
  assert(version, 'rule version filter control is missing')
  system.props.onChange({ target: { value: '校规甲' } })
  tree = page.render()
  tree = page.render()
  version.props.onChange({ target: { value: '2' } })
  tree = page.render()
  await flush(20)
  assert(calls.some(call => call.ratingSystem === '校规甲' && call.ruleVersion === '2'),
    'rating system and rule version must reach findings.list')
  page.hooks.unmount()
})

await test('07-2/07-4 filter changes cancel late export previews and group switches keep cross-page selection', async () => {
  const rows = [modePageRow(1), modePageRow(2)]
  let heldExport = null
  let exportRequests = 0
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'findings.list') {
      if (payload.pageSize === 100) {
        exportRequests += 1
        return new Promise(resolve => { heldExport = resolve })
      }
      return { ok: true, query: { revision: 'v1' },
        list: { rows, total: rows.length, page: 1, pages: 1, pageSize: 50 },
        stats: { total: rows.length, gradeComplete: true, grades: { high: rows.length }, states: { confirmed: rows.length } },
        counts: {}, meta: {} }
    }
    if (endpoint === 'findings.groups') {
      return { ok: true, query: { revision: 'v1' },
        groups: [{ target: 'group', count: rows.length, items: rows }],
        stats: { total: rows.length, gradeComplete: true, grades: { high: rows.length }, states: { confirmed: rows.length } },
        counts: {}, meta: {} }
    }
    return { ok: true }
  }
  const page = mount(Ui.ModePage, { mode: 'pentest', scope: 'session', sessionId: 's1' })
  await flush(25)
  let tree = page.render()
  const findAction = label => nodes(tree).find(node =>
    textOf(node).trim() === label && typeof node.props?.onClick === 'function')
  const checkbox = nodes(tree).find(node => node.type === 'input' && node.props?.type === 'checkbox')
  assert(checkbox)
  checkbox.props.onChange({ target: { checked: true } })
  tree = page.render()
  assert(findAction('导出选中报告（1）') && !findAction('导出选中报告（1）').props.disabled,
    'selection must be visible before filter/export')
  const exportMenu = nodes(tree).find(node => textOf(node).trim() === '导出 ▾' && typeof node.props?.onClick === 'function')
  exportMenu.props.onClick({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 0 }) } })
  tree = page.render()
  nodes(tree).find(node => Array.isArray(node.props?.items)).props.items
    .find(item => item.label === '全部（表格）').onClick()
  await flush(10)
  assert(heldExport && exportRequests >= 1, 'export request must be in flight')
  const severity = findInput(tree, '按正式等级筛选发现')
  severity.props.onChange({ target: { value: 'high' } })
  page.render()
  page.render()
  await flush(20)
  heldExport({ ok: true, revision: 'v1', completeness: { sourceComplete: true, gradeComplete: true },
    list: { rows, total: rows.length, page: 1, pages: 1 } })
  await flush(30)
  tree = page.render()
  assert(!nodes(tree).some(node => node.props?.['aria-label'] === '报告预览'), 'late export response must not reopen preview')
  const firstBox = nodes(tree).find(node => node.type === 'input' && node.props?.type === 'checkbox')
  firstBox.props.onChange({ target: { checked: true } })
  tree = page.render()
  const group = findAction('按目标分组')
  assert(group)
  group.props.onClick()
  await flush(30)
  tree = page.render()
  assert(findAction('导出选中报告（1）'), 'group switch must preserve selected rows')
  page.hooks.unmount()
})

console.log(failed ? `\n${failed} finding presentation UI checks failed` : '\nfinding presentation UI checks passed')
process.exitCode = failed ? 1 : 0
