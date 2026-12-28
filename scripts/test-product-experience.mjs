import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
const patched = source
  .replace('__SAKER_ICONS__', 'function ChatIcon(){ return null; }')
  .replace('var SAKER_WB_CSS = __SAKER_WB_CSS__;', 'var SAKER_WB_CSS = "";')
  .replace('var SAKER_DESIGN_CSS = __SAKER_DESIGN_CSS__;', 'var SAKER_DESIGN_CSS = "";')
  .replace('function api(endpoint, payload) {', 'function api(endpoint, payload) { return globalThis.__ProductApi(endpoint, payload);')
  .replace('module.exports = { name:', 'globalThis.__ProductUi = { CurationAction, SakerProductHandoffPanel, SakerAuditPage, SessionLedgerAction, taskStatusLabel, taskStopChipText }; module.exports = { name:')

class Hooks {
  constructor() { this.cells = []; this.cursor = 0; this.pending = [] }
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
const windowStub = {
  innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 0,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true },
  getComputedStyle: () => ({ overflowY: 'visible' }),
  __ModuleLoader__: { load(spec) { globalThis.__Factory = spec.factory } },
}
const downloads = []
const clipboardWrites = []
const documentStub = {
  visibilityState: 'visible', addEventListener() {}, removeEventListener() {},
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  createElement: () => ({ href: '', download: '', click() { downloads.push(this.download) }, remove() {} }),
  body: { appendChild() {}, removeChild() {} },
}
const sandbox = {
  console, JSON, Date, Math, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, Symbol,
  TextEncoder, TextDecoder,
  Blob: class { constructor(parts, options) { this.parts = parts; this.type = options?.type || '' } },
  URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
  setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: id => clearTimeout(id),
  window: windowStub, document: documentStub,
  localStorage: windowStub.localStorage,
  CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
  React: ReactStub, navigator: { clipboard: { writeText: async text => { clipboardWrites.push(text) } } },
  scopeContextFor: async () => ({}),
}
vm.createContext(sandbox)
vm.runInContext(patched, sandbox, { filename: 'saker-product-experience-ui.js' })
const factory = globalThis.__Factory
factory(name => { if (name === 'react') return ReactStub; throw new Error('unexpected module ' + name) })
const Ui = sandbox.__ProductUi
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve() }
const nodes = (node, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (typeof node.type === 'function' && ['SakerSettingsHeader', 'sakerMarkdownPreview'].includes(node.type.name)) {
    return nodes(node.type(node.props || {}), out)
  }
  out.push(node)
  for (const child of node.children || []) nodes(child, out)
  return out
}
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : node && typeof node === 'object'
    ? (typeof node.type === 'function' && ['SakerSettingsHeader', 'sakerMarkdownPreview'].includes(node.type.name)
      ? textOf(node.type(node.props || {}))
      : (node.children || []).map(textOf).join(''))
    : ''
const mount = (component, props) => {
  const hooks = new Hooks()
  const render = () => { activeHooks = hooks; return hooks.render(component, props) }
  return { hooks, render, tree: render(), props }
}
const findButton = (tree, label) => nodes(tree).find(node => node.type === 'button' && textOf(node).trim() === label)
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

let apiHandler = async () => ({ ok: true })
const calls = []
sandbox.__ProductApi = (endpoint, payload) => {
  calls.push({ endpoint, payload: JSON.parse(JSON.stringify(payload || {})) })
  return apiHandler(endpoint, payload)
}

await test('unused curation actions never query availability or display errors', async () => {
  apiHandler = async endpoint => {
    if (endpoint === 'curation.available') throw new Error('model unavailable')
    return { ok: true }
  }
  for (const count of [1, 20]) {
    calls.length = 0
    const components = Array.from({ length: count }, () => mount(Ui.CurationAction, { sessionId: 'ordinary-session' }))
    await flush(16)
    const rendered = components.map(component => textOf(component.render()))
    assert.equal(calls.filter(call => call.endpoint === 'curation.available').length, 0)
    assert.equal(calls.length, 0, 'mounting an unused action must not perform any product query')
    assert(rendered.every(text => !text.includes('读取失败')))
    assert(rendered.every(text => !text.includes('模型信息')))
    components.forEach(component => component.hooks.unmount())
  }
})

await test('active use reveals one availability error only inside the opened panel', async () => {
  calls.length = 0
  apiHandler = async endpoint => {
    if (endpoint === 'curation.latest') return { ok: true, text: '当前回答正文', sourceRef: 'assistant:one' }
    if (endpoint === 'curation.available') return { ok: false, error: '模型信息读取失败' }
    return { ok: true }
  }
  const component = mount(Ui.CurationAction, { sessionId: 'active-session' })
  assert.equal(calls.length, 0)
  await findButton(component.tree, '整理为知识').props.onClick()
  await flush(16)
  component.tree = component.render()
  const text = textOf(component.tree)
  assert.match(text, /模型信息读取失败/)
  assert.equal(calls.filter(call => call.endpoint === 'curation.available').length, 1)
  assert.equal(calls.filter(call => call.endpoint === 'curation.start').length, 0)
  component.hooks.unmount()
})

await test('switching sessions clears old content before any new response and ignores late A data', async () => {
  calls.length = 0
  const oldAvailability = deferred()
  apiHandler = async endpoint => {
    if (endpoint === 'curation.latest') return { ok: true, text: 'A-only answer', sourceRef: 'assistant:A' }
    if (endpoint === 'curation.available') return oldAvailability.promise
    return { ok: true }
  }
  const props = { sessionId: 'session-A' }
  const component = mount(Ui.CurationAction, props)
  const started = findButton(component.tree, '整理为知识').props.onClick()
  await flush(8)
  assert.equal(calls.filter(call => call.endpoint === 'curation.available').length, 1)
  props.sessionId = 'session-B'
  component.tree = component.render()
  const firstFrame = textOf(component.tree)
  assert(!firstFrame.includes('A-only'))
  assert(!firstFrame.includes('session-A'))
  assert(!findButton(component.tree, '关闭'), 'session switch must close the old modal')
  oldAvailability.resolve({ ok: true, available: true, model: { provider: 'demo', model: 'A-only-model' }, route: 'local' })
  await started
  await flush(16)
  component.tree = component.render()
  const afterLate = textOf(component.tree)
  assert(!afterLate.includes('A-only'))
  assert(!afterLate.includes('A-only-model'))
  assert.equal(calls.filter(call => call.endpoint === 'curation.latest' && call.payload.sessionId === 'session-B').length, 0,
    'closing the old action must not start a new work request for B')
  component.hooks.unmount()
})

await test('a fresh B component remains isolated from an old A request', async () => {
  const oldAvailability = deferred()
  apiHandler = async endpoint => {
    if (endpoint === 'curation.latest') return { ok: true, text: 'A-only answer', sourceRef: 'assistant:A' }
    if (endpoint === 'curation.available') return oldAvailability.promise
    return { ok: true }
  }
  const propsA = { sessionId: 'A' }
  const a = mount(Ui.CurationAction, propsA)
  const started = findButton(a.tree, '整理为知识').props.onClick()
  await flush(8)
  const b = mount(Ui.CurationAction, { sessionId: 'B' })
  oldAvailability.resolve({ ok: true, available: true, model: { provider: 'demo', model: 'A-only-model' }, route: 'local' })
  await started
  await flush(16)
  a.tree = a.render(); b.tree = b.render()
  assert(!textOf(b.tree).includes('A-only'))
  assert(!textOf(b.tree).includes('A-only-model'))
  a.hooks.unmount(); b.hooks.unmount()
})

await test('source keeps composer placeholders owned by the host', () => {
  assert(!source.includes('data-composer-placeholder'))
})

function handoffRow(overrides = {}) {
  return {
    docId: 'handoff-1', title: '青禾读书会交接单', status: 'active', statusLabel: '当前可用',
    revision: 1, digest: 'digest-v1', pendingOpen: 1, pendingCount: 2, canEdit: true, canView: true,
    updatedAt: '2026-03-01T10:00:00.000Z', ...overrides,
  }
}
function handoffDetail(overrides = {}) {
  const doc = handoffRow(overrides)
  return {
    ok: true, currentRevision: doc.revision,
    document: {
      ...doc, body: 'R01 09:00 东厅 确认 24；合计 46。', preview: '# 青禾读书会交接单\n\n- 版本：v1\n\nR01 09:00 东厅 确认 24；合计 46。',
      effectiveDate: '2026-03-01', supersedes: '', sourceRefs: [{ label: 'M1 报名表', sourceId: 'm1' }],
      pendingItems: [{ id: 'p1', text: '核对 R02 场地', resolved: false }], changes: [{ revision: 1, at: '2026-03-01', summary: '创建交接文档', notes: [] }],
    },
  }
}

await test('handoff panel creates, edits, previews and downloads a versioned document', async () => {
  downloads.length = 0
  let savePayload = null, downloadPayload = null
  let current = handoffDetail()
  apiHandler = async (endpoint, payload) => {
    if (endpoint === 'product.docs.list') return { ok: true, total: 1, rows: [handoffRow()], nextOffset: null }
    if (endpoint === 'product.docs.read') return current
    if (endpoint === 'product.docs.save') {
      savePayload = payload
      current = handoffDetail({ revision: 2, digest: 'digest-v2', title: '青禾读书会交接单（已核对）' })
      return { ok: true, docId: 'handoff-1', revision: 2, digest: 'digest-v2', title: '青禾读书会交接单（已核对）' }
    }
    if (endpoint === 'product.docs.preview') return { ok: true, preview: '# 青禾读书会交接单（已核对）\n\n- 版本：v2', snapshot: { docId: 'handoff-1', revision: 2, digest: 'digest-v2' }, document: current.document }
    if (endpoint === 'product.docs.download') {
      downloadPayload = payload
      return { ok: true, filename: '青禾读书会交接单-v2.md', mime: 'text/markdown;charset=utf-8', revision: 2, digest: 'digest-v2', text: '# 青禾读书会交接单（已核对）\n\n- 版本：v2' }
    }
    return { ok: true }
  }
  const component = mount(Ui.SakerProductHandoffPanel, { rootId: 'session-1' })
  await flush(16)
  component.tree = component.render()
  assert.match(textOf(component.tree), /青禾读书会交接单/)
  const rowButton = nodes(component.tree).find(node => node.type === 'button' && textOf(node).includes('青禾读书会交接单'))
  rowButton.props.onClick()
  await flush(16)
  component.tree = component.render()
  assert.match(textOf(component.tree), /编辑/)
  const editButton = findButton(component.tree, '编辑')
  editButton.props.onClick()
  component.tree = component.render()
  const titleInput = nodes(component.tree).find(node => node.type === 'input' && node.props.value === '青禾读书会交接单')
  titleInput.props.onChange({ target: { value: '青禾读书会交接单（已核对）' } })
  component.tree = component.render()
  await findButton(component.tree, '保存新版').props.onClick()
  await flush(16)
  component.tree = component.render()
  assert.equal(savePayload.baseRevision, 1)
  assert.match(savePayload.requestId, /^handoff-/)
  assert.match(textOf(component.tree), /保存成功（v2）/)
  await findButton(component.tree, '预览 Markdown').props.onClick()
  await flush(16)
  component.tree = component.render()
  assert.match(textOf(component.tree), /预览快照：v2/)
  await findButton(component.tree, '下载 Markdown').props.onClick()
  await flush(16)
  assert.equal(downloadPayload.expectedDigest, 'digest-v2')
  assert.equal(downloads.length, 1)
  assert.match(downloads[0], /青禾读书会交接单-v2\.md/)
  component.hooks.unmount()
})

await test('handoff panel reconciles a lost save response without writing twice', async () => {
  let saveCalls = 0, requestCalls = 0
  let current = handoffDetail()
  let saved = null
  apiHandler = async (endpoint, payload) => {
    if (endpoint === 'product.docs.list') return { ok: true, total: 1, rows: [handoffRow()], nextOffset: null }
    if (endpoint === 'product.docs.read') return current
    if (endpoint === 'product.docs.save') {
      saveCalls += 1
      saved = { docId: 'handoff-1', revision: 2, digest: 'digest-v2', title: '青禾读书会交接单（已核对）' }
      current = handoffDetail({ revision: 2, digest: 'digest-v2', title: '青禾读书会交接单（已核对）' })
      throw Error('network response lost')
    }
    if (endpoint === 'product.docs.request') {
      requestCalls += 1
      return { ok: true, found: true, request: { ...saved, action: 'save', status: 'completed' } }
    }
    return { ok: true }
  }
  const component = mount(Ui.SakerProductHandoffPanel, { rootId: 'session-1' })
  await flush(16)
  component.tree = component.render()
  nodes(component.tree).find(node => node.type === 'button' && textOf(node).includes('青禾读书会交接单')).props.onClick()
  await flush(16)
  component.tree = component.render()
  findButton(component.tree, '编辑').props.onClick()
  component.tree = component.render()
  nodes(component.tree).find(node => node.type === 'input' && node.props.value === '青禾读书会交接单').props.onChange({ target: { value: '青禾读书会交接单（已核对）' } })
  component.tree = component.render()
  await findButton(component.tree, '保存新版').props.onClick()
  await flush(24)
  component.tree = component.render()
  assert.equal(saveCalls, 1)
  assert.equal(requestCalls, 1)
  assert.match(textOf(component.tree), /已核对：原提交已保存（v2）/)
  component.hooks.unmount()
})

await test('handoff panel blocks stale download and exposes read-only state', async () => {
  downloads.length = 0
  let downloadCalls = 0
  let current = handoffDetail({ canEdit: false })
  apiHandler = async (endpoint, payload) => {
    if (endpoint === 'product.docs.list') return { ok: true, total: 1, rows: [handoffRow({ canEdit: false })], nextOffset: null }
    if (endpoint === 'product.docs.read') return current
    if (endpoint === 'product.docs.preview') return { ok: true, preview: '# 旧预览', snapshot: { docId: 'handoff-1', revision: 1, digest: 'digest-v1' }, document: current.document }
    if (endpoint === 'product.docs.download') {
      downloadCalls += 1
      throw Object.assign(Error('当前文档已变化；旧预览已失效'), { code: 'stale_preview' })
    }
    return { ok: true }
  }
  const component = mount(Ui.SakerProductHandoffPanel, { rootId: 'session-1' })
  await flush(16)
  component.tree = component.render()
  nodes(component.tree).find(node => node.type === 'button' && textOf(node).includes('青禾读书会交接单')).props.onClick()
  await flush(16)
  component.tree = component.render()
  assert(!findButton(component.tree, '编辑'))
  assert(!findButton(component.tree, '继续编辑'))
  assert(findButton(component.tree, '恢复编辑'))
  await findButton(component.tree, '预览 Markdown').props.onClick()
  await flush(16)
  component.tree = component.render()
  await findButton(component.tree, '下载 Markdown').props.onClick()
  await flush(16)
  component.tree = component.render()
  assert.equal(downloadCalls, 1)
  assert.equal(downloads.length, 0)
  assert.match(textOf(component.tree), /下载未完成/)
  component.hooks.unmount()
})

await test('handoff panel treats a cancelled system save as no file written', async () => {
  downloads.length = 0
  let current = handoffDetail()
  apiHandler = async endpoint => {
    if (endpoint === 'product.docs.list') return { ok: true, total: 1, rows: [handoffRow()], nextOffset: null }
    if (endpoint === 'product.docs.read') return current
    if (endpoint === 'product.docs.preview') return { ok: true, preview: '# 预览', snapshot: { docId: 'handoff-1', revision: 1, digest: 'digest-v1' }, document: current.document }
    if (endpoint === 'product.docs.download') return { ok: true, filename: 'handoff-v1.md', mime: 'text/markdown;charset=utf-8', revision: 1, digest: 'digest-v1', text: '# 预览' }
    return { ok: true }
  }
  windowStub.showSaveFilePicker = async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }) }
  try {
    const component = mount(Ui.SakerProductHandoffPanel, { rootId: 'session-1' })
    await flush(16)
    component.tree = component.render()
    nodes(component.tree).find(node => node.type === 'button' && textOf(node).includes('青禾读书会交接单')).props.onClick()
    await flush(16)
    component.tree = component.render()
    await findButton(component.tree, '预览 Markdown').props.onClick()
    await flush(16)
    component.tree = component.render()
    await findButton(component.tree, '下载 Markdown').props.onClick()
    await flush(16)
    component.tree = component.render()
    assert.equal(downloads.length, 0)
    assert.match(textOf(component.tree), /已取消保存，未写入文件/)
    component.hooks.unmount()
  } finally {
    delete windowStub.showSaveFilePicker
  }
})

await test('continue editing restores the retained handoff draft without another API write', async () => {
  calls.length = 0
  let current = handoffDetail()
  apiHandler = async endpoint => {
    if (endpoint === 'product.docs.list') return { ok: true, total: 1, rows: [handoffRow()], nextOffset: null }
    if (endpoint === 'product.docs.read') return current
    return { ok: true }
  }
  const component = mount(Ui.SakerProductHandoffPanel, { rootId: 'session-1' })
  await flush(16)
  component.tree = component.render()
  nodes(component.tree).find(node => node.type === 'button' && textOf(node).includes('青禾读书会交接单')).props.onClick()
  await flush(16)
  component.tree = component.render()
  findButton(component.tree, '编辑').props.onClick()
  component.tree = component.render()
  const body = nodes(component.tree).find(node => node.type === 'textarea' && String(node.props.value).includes('合计 46'))
  body.props.onChange({ target: { value: body.props.value + '；保留未保存修改' } })
  component.tree = component.render()
  await findButton(component.tree, '取消').props.onClick()
  component.tree = component.render()
  const continueButton = findButton(component.tree, '继续编辑')
  assert(continueButton, 'a retained editable draft must expose one continue-editing action')
  assert(!findButton(component.tree, '编辑'), 'continue editing replaces the generic edit label while a draft exists')
  const before = calls.length
  await continueButton.props.onClick()
  component.tree = component.render()
  assert.equal(calls.length, before, 'continue editing must not issue a write or background task')
  const restored = nodes(component.tree).find(node => node.type === 'textarea' && String(node.props.value).includes('保留未保存修改'))
  assert(restored, 'the unsaved draft text must be restored')
  assert(findButton(component.tree, '保存新版'), 'continue editing returns to the editor with save still explicit')
  component.hooks.unmount()
})

function auditFixture(overrides = {}) {
  return {
    scope: { sessionId: 's1', cutoff: '2026-03-01T00:00:03Z', completeness: 'complete', timezone: 'Asia/Shanghai' },
    summary: {
      rawRows: 5283, uniqueCalls: 2444, terminalCalls: 2444, runningCalls: 0, messageRows: 2839,
      messages: { auto: 2822, client: 17, confirmedHuman: null, unknown: 0 },
      results: { available: true, events: 2446, uniqueIds: 2444 },
      versions: { segments: [{ version: '0.9.112', calls: 443 }, { version: '0.9.115', calls: 1394 }] },
      claims: [{ status: 'unproven' }],
      categories: { listedTotal: 2309, otherTotal: 135 },
      snapshot: { bytes: 19363362, sha256: 'a2588f100854f07600aceced03bcb9de6130a944a5eb918afb4fed86a30c7e64' },
      corrections: [{ id: 'corr-1' }],
    },
    markdown: '# Saker 过程审计报告\n\n## A01 记录与调用分母\n\n- 唯一调用：2444\n',
    ...overrides,
  }
}

await test('audit page shows one projection and copies/downloads the same report', async () => {
  downloads.length = 0; clipboardWrites.length = 0
  const audit = auditFixture()
  let exportPayload = null
  apiHandler = async (endpoint, payload) => {
    if (endpoint === 'trace.audit') return { ok: true, audit }
    if (endpoint === 'trace.audit-export') {
      exportPayload = payload
      return { ok: true, filename: 'trace-audit-s1.md', text: audit.markdown, mime: 'text/markdown;charset=utf-8' }
    }
    return { ok: true }
  }
  const component = mount(Ui.SakerAuditPage, { sessionId: 's1' })
  await flush(16)
  component.tree = component.render()
  const text = textOf(component.tree)
  assert.match(text, /原始行/)
  assert.match(text, /5283/)
  assert.match(text, /2444/)
  assert.match(text, /2309 \/ 135/)
  assert.match(text, /未核实/)
  await findButton(component.tree, '复制报告').props.onClick()
  await flush(8)
  assert.equal(clipboardWrites.length, 1)
  assert.equal(clipboardWrites[0], audit.markdown)
  await findButton(component.tree, '下载 Markdown').props.onClick()
  await flush(16)
  assert.equal(exportPayload.sessionId, 's1')
  assert.equal(downloads.length, 1)
  assert.equal(downloads[0], 'trace-audit-s1.md')
  component.hooks.unmount()
})

await test('audit page visibly reports result conflicts instead of hiding them in the JSON tail', async () => {
  const audit = auditFixture({
    summary: {
      ...auditFixture().summary,
      results: { available: true, events: 2446, uniqueIds: 2444, conflictCount: 1 },
    },
  })
  apiHandler = async endpoint => {
    if (endpoint === 'trace.audit') return { ok: true, audit }
    return { ok: true }
  }
  const component = mount(Ui.SakerAuditPage, { sessionId: 's1' })
  await flush(16)
  component.tree = component.render()
  const text = textOf(component.tree)
  assert.match(text, /结果冲突/, 'audit page must label result conflicts')
  assert.match(text, /结果冲突\s*1|结果冲突.*1/, 'audit page must show the conflict count received from the backend')
  component.hooks.unmount()
})

await test('audit page clears old session data before a late response and ignores it', async () => {
  const oldAudit = deferred()
  let calls = 0
  apiHandler = async endpoint => {
    if (endpoint === 'trace.audit') {
      calls += 1
      return calls === 1 ? oldAudit.promise : { ok: true, audit: auditFixture({
        scope: { sessionId: 's2', cutoff: null, completeness: 'trace-only', timezone: 'Asia/Shanghai' },
        summary: { ...auditFixture().summary, rawRows: 1, uniqueCalls: 1 },
      }) }
    }
    return { ok: true }
  }
  const props = { sessionId: 's1' }
  const component = mount(Ui.SakerAuditPage, props)
  await flush(8)
  props.sessionId = 's2'
  component.tree = component.render()
  assert(!textOf(component.tree).includes('5283'), 'old session audit must not survive the first frame')
  oldAudit.resolve({ ok: true, audit: auditFixture() })
  await flush(16)
  component.tree = component.render()
  assert(!textOf(component.tree).includes('5283'), 'late old session response must be ignored')
  component.hooks.unmount()
})

function ledgerFixture(sessionId = 'ledger-s1', overrides = {}) {
  const records = [
    {
      key: 'r-call-1', seq: 1, at: '2026-03-01T16:00:00.000Z', ms: Date.parse('2026-03-01T16:00:00.000Z'),
      local: '03/02 00:00', date: '2026-03-02', minuteKey: '2026-03-02T00:00', kind: 'call',
      categoryLabel: '工具调用', tool: 'pwsh', status: 'ok', order: 1,
    },
    {
      key: 'r-client-1', seq: 2, at: '2026-03-01T16:00:01.000Z', ms: Date.parse('2026-03-01T16:00:01.000Z'),
      local: '03/02 00:00', date: '2026-03-02', minuteKey: '2026-03-02T00:00', kind: 'client',
      categoryLabel: '客户端标记', tool: '', status: '', order: 2,
    },
    {
      key: 'r-auto-1', seq: 3, at: '2026-03-01T18:00:00.000Z', ms: Date.parse('2026-03-01T18:00:00.000Z'),
      local: '03/02 02:00', date: '2026-03-02', minuteKey: '2026-03-02T02:00', kind: 'auto',
      categoryLabel: '自动消息', tool: '', status: '', order: 3,
    },
  ]
  return {
    schemaVersion: 1, sessionId,
    scope: {
      sessionId, timezone: 'Asia/Shanghai', timezoneOffset: '+08:00',
      cutoff: '2026-03-01T18:00:00.000Z', generatedAt: '2026-03-01T18:05:00.000Z',
      completeness: 'complete', source: 'session-transcript', snapshotSha256: 'a'.repeat(64), calculationErrors: [],
    },
    summary: {
      totalRecords: 3, uniqueCalls: 1, autoMessages: 1, clientMarks: 1,
      confirmedHumanMessages: 0, unknownMessages: 0, unclassifiedDelta: 0,
      peakHour: { key: '2026-03-02T00:00', label: '03/02 00:00–01:00', startAt: '2026-03-01T16:00:00.000Z', endAt: '2026-03-01T17:00:00.000Z', count: 2 },
      categories: [],
    },
    times: { startAt: '2026-03-01T15:30:00.000Z', endAt: '2026-03-01T18:00:00.000Z', cutoff: '2026-03-01T18:00:00.000Z' },
    dates: [{ key: '2026-03-02', label: '03-02', count: 3 }],
    categories: [],
    buckets: {
      1: [
        { key: '2026-03-02T00:00', label: '03/02 00:00–01:00', startAt: '2026-03-01T16:00:00.000Z', endAt: '2026-03-01T17:00:00.000Z', count: 2, categories: { call: 1, client: 1, auto: 0, 'confirmed-human': 0, unknown: 0 } },
        { key: '2026-03-02T02:00', label: '03/02 02:00–03:00', startAt: '2026-03-01T18:00:00.000Z', endAt: '2026-03-01T19:00:00.000Z', count: 1, categories: { call: 0, client: 0, auto: 1, 'confirmed-human': 0, unknown: 0 } },
      ],
      3: [
        { key: '2026-03-02T00:00', label: '03/02 00:00–03:00', startAt: '2026-03-01T16:00:00.000Z', endAt: '2026-03-01T19:00:00.000Z', count: 3, categories: { call: 1, client: 1, auto: 1, 'confirmed-human': 0, unknown: 0 } },
      ],
      6: [
        { key: '2026-03-02T00:00', label: '03/02 00:00–06:00', startAt: '2026-03-01T16:00:00.000Z', endAt: '2026-03-01T22:00:00.000Z', count: 3, categories: { call: 1, client: 1, auto: 1, 'confirmed-human': 0, unknown: 0 } },
      ],
    },
    minutes: [
      { key: '2026-03-02T00:00', label: '03/02 00:00', startAt: '2026-03-01T16:00:00.000Z', endAt: '2026-03-01T16:01:00.000Z', count: 2, categories: { call: 1, client: 1, auto: 0, 'confirmed-human': 0, unknown: 0 }, recordKeys: ['r-call-1', 'r-client-1'] },
      { key: '2026-03-02T02:00', label: '03/02 02:00', startAt: '2026-03-01T18:00:00.000Z', endAt: '2026-03-01T18:01:00.000Z', count: 1, categories: { call: 0, client: 0, auto: 1, 'confirmed-human': 0, unknown: 0 }, recordKeys: ['r-auto-1'] },
    ],
    records,
    usage: {
      capturedAt: '2026-03-01T18:05:00.000Z', cutoff: '2026-03-01T18:00:00.000Z',
      boundary: '当前会话全部已记录事件；不按统计日期筛选',
      modelCalls: 2, usageRows: 1, unknownUsageCalls: 1, complete: false, status: 'partial',
      inputTokens: 123, outputTokens: 45, cacheReadTokens: 67, cacheWriteTokens: 0, totalTokens: 235,
      fee: { status: 'unknown', amount: null, reason: '缺少供应商账单与币种，不估算费用。' },
      purposes: {
        all: {
          label: '全部已知用途', status: 'partial', reason: '问答/辅助调用用量未知，未计入合计。',
          modelCalls: 2, usageRows: 1, unknownCalls: 1, complete: false,
          fields: {
            inputTokens: { value: 123, knownSum: 123, missingCalls: 0 },
            outputTokens: { value: 45, knownSum: 45, missingCalls: 0 },
            cacheReadTokens: { value: 67, knownSum: 67, missingCalls: 0 },
            cacheWriteTokens: { value: 0, knownSum: 0, missingCalls: 0 },
          },
        },
        conversation: {
          label: '对话', status: 'partial', reason: '有一次调用缺少缓存写字段。',
          modelCalls: 2, usageRows: 1, unknownCalls: 1, complete: false,
          fields: {
            inputTokens: { value: 123, knownSum: 123, missingCalls: 0 },
            outputTokens: { value: 45, knownSum: 45, missingCalls: 0 },
            cacheReadTokens: { value: 67, knownSum: 67, missingCalls: 0 },
            cacheWriteTokens: { value: null, knownSum: 0, missingCalls: 1 },
          },
        },
        compaction: {
          label: '压缩', status: 'available', reason: '', modelCalls: 0, usageRows: 0, unknownCalls: 0, complete: true,
          fields: {
            inputTokens: { value: 0, knownSum: 0, missingCalls: 0 },
            outputTokens: { value: 0, knownSum: 0, missingCalls: 0 },
            cacheReadTokens: { value: 0, knownSum: 0, missingCalls: 0 },
            cacheWriteTokens: { value: 0, knownSum: 0, missingCalls: 0 },
          },
        },
        auxiliary: {
          label: '问答/辅助', status: 'unavailable', reason: '会话日志未提供可独立核对的问答与辅助调用用量台账。',
          modelCalls: null, usageRows: null, unknownCalls: null, complete: false,
          fields: {
            inputTokens: { value: null, knownSum: null, missingCalls: null },
            outputTokens: { value: null, knownSum: null, missingCalls: null },
            cacheReadTokens: { value: null, knownSum: null, missingCalls: null },
            cacheWriteTokens: { value: null, knownSum: null, missingCalls: null },
          },
        },
      },
    },
    ...overrides,
  }
}

await test('session ledger opens from the current session, renders real projection and drills into records', async () => {
  calls.length = 0
  apiHandler = async endpoint => endpoint === 'session.ledger'
    ? { ok: true, ledger: ledgerFixture('ledger-s1') }
    : { ok: true }
  const component = mount(Ui.SessionLedgerAction, { sessionId: 'ledger-s1' })
  assert.equal(calls.length, 0, 'mounting the header action must not fetch until opened')
  await findButton(component.tree, '▥统计与记录').props.onClick()
  component.tree = component.render()
  await flush(16)
  component.tree = component.render()
  assert.equal(calls.filter(call => call.endpoint === 'session.ledger').length, 1)
  let text = textOf(component.tree)
  assert.match(text, /当前会话 ledger-s1|当前会话 ledger-s/)
  assert.match(text, /记录总数3/)
  assert.match(text, /唯一工具调用1/)
  assert.match(text, /自动消息1/)
  assert.match(text, /客户端标记1/)
  assert.match(text, /单小时峰值2/)
  assert.match(text, /03\/02 00:00–01:00/)
  assert.match(text, /模型调用2/)
  assert.match(text, /缺少供应商账单与币种/)
  assert(!text.includes('5,283') && !text.includes('5283'), 'prototype totals must never be embedded in production UI')
  await findButton(component.tree, '会话记录').props.onClick()
  component.tree = component.render()
  text = textOf(component.tree)
  assert.match(text, /#1/)
  assert.match(text, /pwsh · ok/)
  assert.match(text, /客户端标记/)
  const minuteHeads = nodes(component.tree).filter(node => node.type === 'button'
    && String(node.props.className || '').includes('saker-ledger-minute-head'))
  assert(minuteHeads.length >= 2)
  minuteHeads[0].props.onClick()
  component.tree = component.render()
  const search = nodes(component.tree).find(node => node.type === 'input' && node.props['aria-label'] === '搜索会话记录')
  search.props.onChange({ target: { value: '#3' } })
  component.tree = component.render()
  text = textOf(component.tree)
  assert.match(text, /#3/)
  assert(!text.includes('#1'))
  search.props.onChange({ target: { value: '不存在的记录' } })
  component.tree = component.render()
  assert.match(textOf(component.tree), /没有匹配的记录/)
  await findButton(component.tree, '清除全部筛选').props.onClick()
  component.tree = component.render()
  assert.match(textOf(component.tree), /#1/)
  component.hooks.unmount()
})

await test('session ledger clears old data immediately on session switch and ignores late A data', async () => {
  const old = deferred()
  let count = 0
  apiHandler = async endpoint => {
    if (endpoint !== 'session.ledger') return { ok: true }
    count += 1
    return count === 1 ? old.promise : { ok: true, ledger: ledgerFixture('ledger-B') }
  }
  const props = { sessionId: 'ledger-A' }
  const component = mount(Ui.SessionLedgerAction, props)
  await findButton(component.tree, '▥统计与记录').props.onClick()
  component.tree = component.render()
  await flush(8)
  props.sessionId = 'ledger-B'
  component.tree = component.render()
  assert(!textOf(component.tree).includes('记录总数3'), 'old session data must not survive the switch frame')
  old.resolve({ ok: true, ledger: ledgerFixture('ledger-A') })
  await flush(16)
  component.tree = component.render()
  assert(!textOf(component.tree).includes('03/02 02:00'), 'late A response must not overwrite B')
  component.hooks.unmount()
})

await test('session ledger read failure clears stale rows and supports retry', async () => {
  let attempts = 0
  apiHandler = async endpoint => {
    if (endpoint !== 'session.ledger') return { ok: true }
    attempts += 1
    if (attempts === 1) return { ok: true, ledger: ledgerFixture('ledger-retry') }
    if (attempts === 2) return { ok: false, error: '权限已撤回' }
    return { ok: true, ledger: ledgerFixture('ledger-retry') }
  }
  const component = mount(Ui.SessionLedgerAction, { sessionId: 'ledger-retry' })
  await findButton(component.tree, '▥统计与记录').props.onClick()
  component.tree = component.render()
  await flush(16)
  component.tree = component.render()
  assert.match(textOf(component.tree), /记录总数3/)
  await findButton(component.tree, '刷新').props.onClick()
  component.tree = component.render()
  await flush(16)
  component.tree = component.render()
  const failed = textOf(component.tree)
  assert.match(failed, /权限已撤回/)
  assert(!failed.includes('03/02 02:00'), 'revoked read must clear old data instead of leaving stale rows')
  await findButton(component.tree, '重试').props.onClick()
  component.tree = component.render()
  await flush(16)
  component.tree = component.render()
  assert.match(textOf(component.tree), /记录总数3/)
  component.hooks.unmount()
})

await test('knowledge lifecycle and handoff entry points are present in the shipped source', () => {
  assert(source.includes('knowledge.lifecycle'))
  assert(source.includes('资料不足，标为待核'))
  assert(source.includes('撤回使用'))
  assert(source.includes('交接文档'))
  assert(source.includes('SakerProductHandoffPanel'))
  assert(source.includes('SakerAuditPage'))
})

await test('status labels distinguish reply completion, active task, native pause and unknown sources', () => {
  const api = Ui.taskStatusLabel
  assert.equal(api({ phase: 'running', agentRunning: true }, {}), '本条回复生成中 · 任务进行中')
  assert.equal(api({ phase: 'running', agentRunning: false }, {}), '本条回复已完成 · 任务仍在运行')
  assert.equal(api({ phase: 'waiting-info' }, {}), '等待你确认')
  const policy = { cancelled: false, scenario: 'free', blocker: { code: 'needs-user', source: 'host-user-stop' } }
  assert.equal(api({ phase: 'paused', agentRunning: false }, policy), '已暂停 · 发送新消息继续')
  assert.equal(Ui.taskStopChipText({ pending: false, source: 'host-user-stop' }), '已暂停 · 发送新消息继续')
  assert(!api({ phase: 'paused', agentRunning: false }, {}).includes('你已停止'),
    'an unknown stop source must not be attributed to the user')
})

console.log(failed ? failed + ' product experience checks failed' : 'product experience checks passed')
process.exitCode = failed ? 1 : 0
