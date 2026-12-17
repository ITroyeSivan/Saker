import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')

class KnowledgeHooks {
  constructor() {
    this.cells = []
    this.cursor = 0
    this.pending = []
  }
  useState = (initial) => {
    const index = this.cursor++
    if (!(index in this.cells)) this.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
    return [this.cells[index].value, (next) => {
      this.cells[index].value = typeof next === 'function' ? next(this.cells[index].value) : next
    }]
  }
  useRef = (initial) => {
    const index = this.cursor++
    if (!(index in this.cells)) this.cells[index] = { ref: { current: initial } }
    return this.cells[index].ref
  }
  useEffect = (effect, deps) => {
    const index = this.cursor++
    const old = this.cells[index]
    if (!old || !deps || deps.length !== old.deps.length
      || deps.some((value, i) => !Object.is(value, old.deps[i]))) {
      this.cells[index] = { deps: deps ? deps.slice() : null, cleanup: old && old.cleanup }
      this.pending.push(() => {
        if (old && typeof old.cleanup === 'function') old.cleanup()
        const cleanup = effect()
        this.cells[index].cleanup = typeof cleanup === 'function' ? cleanup : null
      })
    }
  }
  useCallback = (fn) => fn
  run(render, props) {
    this.cursor = 0
    this.pending = []
    const tree = render(props)
    const effects = this.pending
    this.pending = []
    for (const effect of effects) effect()
    return tree
  }
  unmount() {
    for (const cell of this.cells) {
      if (cell && typeof cell.cleanup === 'function') cell.cleanup()
    }
  }
}

function loadKnowledgePage() {
  let activeHooks = null
  let apiImplementation = null
  const createElement = (type, props, ...children) => ({
    type, props: props || {},
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
  })
  const React = {
    Component: class {}, Fragment: 'fragment', createElement,
    useState: (...args) => activeHooks.useState(...args),
    useRef: (...args) => activeHooks.useRef(...args),
    useEffect: (...args) => activeHooks.useEffect(...args),
    useCallback: (...args) => activeHooks.useCallback(...args),
  }
  const patched = source
    .replace('__SAKER_ICONS__', 'var __TEST_ICONS__ = {};')
    .replace('var SAKER_WB_CSS = __SAKER_WB_CSS__;', 'var SAKER_WB_CSS = "";')
    .replace('var SAKER_DESIGN_CSS = __SAKER_DESIGN_CSS__;', 'var SAKER_DESIGN_CSS = "";')
    .replace('function api(endpoint, payload) {', 'function api(endpoint, payload) { return globalThis.__SakerKnowledgeApi(endpoint, payload);')
    .replace('module.exports = { name:', 'globalThis.__SakerKnowledgeExports = { SakerKnowledgePage: SakerKnowledgePage, SakerSettingsHeader: SakerSettingsHeader };\nmodule.exports = { name:')
  let factory = null
  const storage = new Map()
  const localStorage = {
    getItem: (key) => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => storage.set(String(key), String(value)),
    removeItem: (key) => storage.delete(String(key)),
  }
  const document = {
    visibilityState: 'visible', activeElement: null,
    addEventListener: () => {}, removeEventListener: () => {},
    querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  }
  const sandbox = {
    console, JSON, Date, Math, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, Symbol,
    setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0), cancelAnimationFrame: (id) => clearTimeout(id),
    localStorage, document,
    window: {
      localStorage, addEventListener: () => {}, removeEventListener: () => {},
      innerWidth: 1200, innerHeight: 900, scrollX: 0, scrollY: 0,
      getComputedStyle: () => ({ overflowY: 'visible' }),
      __ModuleLoader__: { load: (spec) => { factory = spec.factory } },
    },
    navigator: { clipboard: { writeText: async () => {} } },
    scopeContextFor: async () => ({}),
    __SakerKnowledgeApi: (endpoint, payload) => apiImplementation(endpoint, payload),
  }
  vm.createContext(sandbox)
  vm.runInContext(patched, sandbox, { filename: 'knowledge-paging-probe.js' })
  factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected module ' + name)
  })
  return {
    exports: sandbox.__SakerKnowledgeExports,
    setApi: (fn) => { apiImplementation = fn },
    setHooks: (hooks) => { activeHooks = hooks },
  }
}

const client = loadKnowledgePage()
const walk = (node, predicate, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children || []) walk(child, predicate, out)
  return out
}
const text = (node) => typeof node === 'string' ? node
  : node && typeof node === 'object' ? (node.children || []).map(text).join('') : ''
const waitTick = () => new Promise(setImmediate)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const labels = { pack: '随包资料', history: '本机历史资料', public: '公共导入', project: '当前项目' }
const pageSizeOf = (source) => source === 'history' ? 30 : 50

function makeRows(source, count, prefix = source) {
  return Array.from({ length: count }, (_, index) => ({
    sourceId: source + '-' + String(index).padStart(4, '0'),
    docId: source + '-' + String(index).padStart(4, '0'),
    title: prefix + ' ' + String(index + 1).padStart(3, '0'),
    excerpt: '合成摘要 ' + String(index + 1),
    updatedAt: '2026-12-15T02:35:00.000Z',
    sourceKind: source === 'pack' ? 'bundle' : 'manual',
    sourceLabel: source === 'pack' ? '随包资料' : source === 'history' ? '本机历史' : '测试资料',
    ...(source === 'history' ? { legacy: true, ref: 'legacy-' + source + '-' + index, path: source + '/' + index + '.md' } : {}),
  }))
}

function createState() {
  const state = {
    docs: { pack: [], public: [], project: [], history: [] },
    omitTotal: false,
    failKeys: new Set(),
    listCalls: [],
    beforeList: null,
    filterDocs: null,
    buildListResponse(descriptor) {
      const rows = typeof state.filterDocs === 'function'
        ? state.filterDocs(descriptor)
        : state.docs[descriptor.source].filter((row) => !descriptor.query || row.title.includes(descriptor.query))
      const page = rows.slice(descriptor.offset, descriptor.offset + descriptor.limit)
      const nextOffset = descriptor.offset + page.length < rows.length ? descriptor.offset + page.length : null
      const response = { ok: true, rows: page, nextOffset }
      if (!state.omitTotal || descriptor.endpoint === 'knowledge.legacy-list') response.total = rows.length
      return response
    },
  }
  state.api = async (endpoint, payload = {}) => {
    if (endpoint === 'knowledge.status') {
      return { ok: true, bundleCount: state.docs.pack.length, publicCount: state.docs.public.length,
        projectCount: state.docs.project.length,
        legacy: { available: true, status: 'ready', documents: state.docs.history.length } }
    }
    if (endpoint === 'knowledge.package-batches') return { ok: true, rows: [], nextCursor: null }
    if (endpoint === 'knowledge.read') return { ok: true, text: '合成正文', nextCursor: null }
    if (endpoint !== 'knowledge.list' && endpoint !== 'knowledge.legacy-list') return { ok: true }
    const source = endpoint === 'knowledge.legacy-list' ? 'history'
      : payload.sourceKind === 'bundle' ? 'pack'
        : payload.scope === 'project' || payload.visibility === 'project' ? 'project' : 'public'
    const descriptor = {
      endpoint, source, offset: Number(payload.offset) || 0,
      limit: Number(payload.limit) || pageSizeOf(source),
      query: String(payload.query || ''), excludeSourceKind: String(payload.excludeSourceKind || ''),
    }
    state.listCalls.push(descriptor)
    if (state.beforeList) {
      const override = await state.beforeList(descriptor)
      if (override !== undefined) return override
    }
    if (state.failKeys.has(descriptor.source + ':' + descriptor.offset)) {
      return { ok: false, error: '模拟读取失败' }
    }
    return state.buildListResponse(descriptor)
  }
  return state
}

async function settle(instance, rounds = 8) {
  let tree = null
  for (let i = 0; i < rounds; i += 1) {
    await waitTick()
    tree = instance.render()
  }
  return tree
}

function activeTab(tree) {
  const node = walk(tree, (item) => item.type === 'button' && item.props.role === 'tab' && item.props['aria-selected'] === 'true')[0]
  return node ? text(node) : ''
}
function tabButton(tree, source) {
  return walk(tree, (item) => item.type === 'button' && item.props.role === 'tab' && text(item) === labels[source])[0]
}
function rowNodes(tree) {
  return walk(tree, (item) => item.type === 'button' && String(item.props.className || '').split(/\s+/).includes('saker-knowledge-row'))
}
function rowTitles(tree) {
  return rowNodes(tree).map((row) => text(walk(row, (item) => item.type === 'strong')[0]))
}
function rowKeys(tree) {
  return rowNodes(tree).map((row) => row.props['data-knowledge-row'])
}
function pagination(tree) {
  return walk(tree, (item) => item.type === 'nav' && item.props['aria-label'] === '知识库分页')[0] || null
}
function pageButton(tree, label) {
  const nav = pagination(tree)
  return nav && walk(nav, (item) => item.type === 'button' && text(item) === label)[0]
}
function exactButton(tree, label) {
  return walk(tree, (item) => item.type === 'button' && text(item) === label)[0]
}
function searchInput(tree) {
  return walk(tree, (item) => item.props && item.props['aria-label'] === '搜索知识')[0]
}

function mountPage(state, props = {}) {
  const hooks = new KnowledgeHooks()
  let currentProps = { settingsMode: true, rootId: 'session-demo', sessionLabel: 'demo', scopeReady: true, ...props }
  const render = (nextProps) => {
    if (nextProps) currentProps = { ...currentProps, ...nextProps }
    client.setHooks(hooks)
    return hooks.run((value) => client.exports.SakerKnowledgePage(value), currentProps)
  }
  return { hooks, render, unmount: () => hooks.unmount() }
}

async function boot(state, source = 'public') {
  client.setApi(state.api)
  const instance = mountPage(state)
  instance.render()
  let tree = await settle(instance)
  if (source !== 'public') {
    tabButton(tree, source).props.onClick()
    tree = await settle(instance)
  }
  return { instance, tree }
}

async function verifySourcePaging() {
  const sizes = {
    pack: [0, 1, 50, 51],
    public: [0, 1, 50, 51],
    project: [0, 1, 50, 51],
    history: [0, 1, 30, 31],
  }
  for (const source of Object.keys(labels)) {
    for (const count of sizes[source]) {
      const state = createState()
      state.docs[source] = makeRows(source, count)
      const { instance, tree: firstTree } = await boot(state, source)
      let tree = firstTree
      if (source === 'public') {
        assert(state.listCalls.filter((call) => call.source === 'public').every((call) => call.excludeSourceKind === 'bundle'),
          'public-import requests exclude bundled records instead of mixing sources')
      }
      assert.equal(activeTab(tree), labels[source], source + ': correct source tab stays active')
      assert.deepEqual(rowTitles(tree), makeRows(source, Math.min(count, pageSizeOf(source))).map((row) => row.title),
        source + ': first page has the right rows')
      const expectedIds = makeRows(source, count).map((row) => source === 'history' ? row.ref : row.sourceId)
      const firstIds = rowKeys(tree)
      if (count <= pageSizeOf(source)) {
        assert.equal(pagination(tree), null, source + ': a single page does not show pager')
      } else {
        for (let round = 0; round < 2; round += 1) {
          let nav = pagination(tree)
          assert.ok(nav, source + ': first page has pager when another page exists')
          assert.equal(pageButton(tree, '上一页').props.disabled, true, source + ': first page disables previous')
          assert.equal(pageButton(tree, '下一页').props.disabled, false, source + ': first page enables next')
          pageButton(tree, '下一页').props.onClick()
          tree = await settle(instance)
          assert.deepEqual(rowTitles(tree), makeRows(source, count).slice(pageSizeOf(source)).map((row) => row.title),
            source + ': final page keeps the remaining rows')
          const lastIds = rowKeys(tree)
          assert.deepEqual(firstIds.concat(lastIds), expectedIds,
            source + ': traversing both pages covers every record once in order')
          assert.equal(new Set(firstIds.concat(lastIds)).size, count)
          nav = pagination(tree)
          assert.ok(nav, source + ': final page still shows pager')
          assert.equal(pageButton(tree, '上一页').props.disabled, false, source + ': final page enables previous')
          assert.equal(pageButton(tree, '下一页').props.disabled, true, source + ': final page disables next')
          pageButton(tree, '上一页').props.onClick()
          tree = await settle(instance)
          assert.deepEqual(rowTitles(tree), makeRows(source, pageSizeOf(source)).map((row) => row.title),
            source + ': previous returns the same first-page IDs in order')
          assert.deepEqual(rowKeys(tree), firstIds)
        }
      }
      instance.unmount()
    }
  }
  console.log('ok   four knowledge sources handle 0/single/exact/extra page boundaries in both directions')
}

async function verifyFailureRetentionAndRetry() {
  const state = createState()
  state.docs.public = makeRows('public', 51)
  const { instance, tree: initial } = await boot(state)
  assert.equal(rowTitles(initial).length, 50)
  state.failKeys.add('public:50')
  pageButton(initial, '下一页').props.onClick()
  let tree = await settle(instance)
  assert.equal(rowTitles(tree).length, 50, 'failed page load keeps the last successful rows')
  assert.ok(text(tree).includes('读取知识失败：模拟读取失败'))
  assert.ok(exactButton(tree, '重试'), 'failure exposes retry')
  assert.ok(pagination(tree), 'last successful page remains navigable after failure')
  assert.equal(pageButton(tree, '上一页').props.disabled, true)
  state.failKeys.clear()
  exactButton(tree, '重试').props.onClick()
  tree = await settle(instance)
  assert.deepEqual(rowTitles(tree), makeRows('public', 51).slice(50).map((row) => row.title))
  assert.equal(pageButton(tree, '上一页').props.disabled, false)
  assert.equal(pageButton(tree, '下一页').props.disabled, true)
  assert.deepEqual(state.listCalls.filter((call) => call.source === 'public').map((call) => call.offset), [0, 50, 50])
  instance.unmount()
  console.log('ok   failed knowledge page keeps rows and position, retry replaces it on success')
}

async function verifyEmptyLastPageBackoff() {
  {
    const state = createState()
    const initialRows = makeRows('public', 51)
    state.docs.public = initialRows.slice()
    const { instance, tree: initial } = await boot(state)
    state.docs.public = initialRows.slice(0, 50)
    pageButton(initial, '下一页').props.onClick()
    let tree = await settle(instance, 12)
    assert.equal(rowTitles(tree).length, 50, 'known total sends an emptied last page back to the last valid page')
    assert.equal(pagination(tree), null)
    const callsBefore = state.listCalls.filter((call) => call.source === 'public').map((call) => call.offset)
    assert.deepEqual(callsBefore, [0, 50, 0])
    await sleep(20)
    tree = await settle(instance)
    assert.deepEqual(state.listCalls.filter((call) => call.source === 'public').map((call) => call.offset), callsBefore,
      'automatic backoff must stop after reaching a non-empty page')
    assert.equal(rowTitles(tree).length, 50)
    instance.unmount()
  }
  {
    const state = createState()
    state.omitTotal = true
    state.docs.public = makeRows('public', 101)
    const { instance, tree: first } = await boot(state)
    const input = searchInput(first)
    input.props.onChange({ target: { value: 'public' } })
    instance.render()
    await sleep(260)
    let tree = await settle(instance, 12)
    assert.equal(state.listCalls.filter((call) => call.source === 'public').at(-1).query, 'public',
      'debounced filter request must be the active page query')
    assert.equal(rowTitles(tree).length, 50)
    assert.equal(pageButton(tree, '下一页').props.disabled, false)
    pageButton(tree, '下一页').props.onClick()
    tree = await settle(instance, 12)
    assert.equal(rowTitles(tree).length, 50)
    state.docs.public = []
    const before = state.listCalls.filter((call) => call.source === 'public').length
    pageButton(tree, '下一页').props.onClick()
    tree = await settle(instance, 12)
    const afterCalls = state.listCalls.filter((call) => call.source === 'public').slice(before).map((call) => call.offset)
    assert.deepEqual(afterCalls, [100, 50], 'without a total, an empty page backs off exactly once')
    assert.equal(rowTitles(tree).length, 0)
    assert.ok(exactButton(tree, '返回上一页'), 'still-empty middle page offers a manual return')
    assert.ok(exactButton(tree, '重试'), 'still-empty middle page offers retry')
    await sleep(20)
    tree = await settle(instance, 4)
    assert.deepEqual(state.listCalls.filter((call) => call.source === 'public').slice(before).map((call) => call.offset), afterCalls,
      'stopped backoff never loops')
    instance.unmount()
  }
  console.log('ok   emptied last page backs off by trusted total or one page and never loops')
}

async function verifyStaleResponsesAndDetailReturn() {
  {
    const state = createState()
    state.docs.public = makeRows('public', 2)
    state.docs.pack = makeRows('pack', 2)
    const held = []
    state.beforeList = (descriptor) => {
      if (descriptor.source === 'public') return new Promise((resolve) => held.push({ descriptor, resolve }))
      return undefined
    }
    const { instance, tree: initial } = await boot(state, 'pack')
    assert.equal(activeTab(initial), labels.pack)
    assert.deepEqual(rowTitles(initial), makeRows('pack', 2).map((row) => row.title))
    for (const request of held) request.resolve(state.buildListResponse(request.descriptor))
    const tree = await settle(instance)
    assert.equal(activeTab(tree), labels.pack)
    assert.deepEqual(rowTitles(tree), makeRows('pack', 2).map((row) => row.title),
      'a stale reply from the previous source cannot replace the current source')
    instance.unmount()
  }
  {
    const state = createState()
    state.docs.public = makeRows('public', 51)
    let oldRequestResolve = null
    state.beforeList = (descriptor) => {
      if (descriptor.query === '旧筛选') {
        return new Promise((resolve) => { oldRequestResolve = resolve })
      }
      if (descriptor.query === '新筛选') {
        const row = makeRows('public', 1, '新响应')[0]
        return Promise.resolve({ ok: true, rows: [row], total: 1, nextOffset: null })
      }
      return undefined
    }
    const { instance, tree: first } = await boot(state)
    searchInput(first).props.onChange({ target: { value: '旧筛选' } })
    instance.render()
    await sleep(260)
    let tree = await settle(instance, 10)
    assert.equal(typeof oldRequestResolve, 'function', 'old filter request is in flight')
    searchInput(tree).props.onChange({ target: { value: '新筛选' } })
    instance.render()
    await sleep(260)
    tree = await settle(instance, 10)
    assert.deepEqual(rowTitles(tree), ['新响应 001'])
    oldRequestResolve({ ok: true, rows: makeRows('public', 1, '旧响应'), total: 1, nextOffset: null })
    tree = await settle(instance)
    assert.deepEqual(rowTitles(tree), ['新响应 001'], 'a stale filtered reply is discarded')
    assert.equal(searchInput(tree).props.value, '新筛选')
    instance.unmount()
  }
  {
    const state = createState()
    state.docs.pack = makeRows('pack', 51)
    const { instance, tree: first } = await boot(state, 'pack')
    searchInput(first).props.onChange({ target: { value: 'pack' } })
    instance.render()
    await sleep(260)
    let tree = await settle(instance, 10)
    pageButton(tree, '下一页').props.onClick()
    tree = await settle(instance, 10)
    const lastRow = rowNodes(tree)[0]
    assert.ok(lastRow && text(lastRow).includes('pack 051'))
    lastRow.props.onClick()
    tree = await settle(instance, 6)
    const back = walk(tree, (node) => node.type === 'button' && String(node.props.className || '').includes('saker-settings-back'))[0]
    assert.ok(back, 'knowledge detail has a back control')
    back.props.onClick()
    await sleep(20)
    tree = await settle(instance, 6)
    assert.equal(activeTab(tree), labels.pack)
    assert.equal(searchInput(tree).props.value, 'pack')
    assert.deepEqual(rowTitles(tree), makeRows('pack', 51).slice(50).map((row) => row.title))
    assert.equal(pageButton(tree, '上一页').props.disabled, false)
    assert.equal(pageButton(tree, '下一页').props.disabled, true)
    instance.unmount()
  }
  assert.ok(source.includes('returnEntryRef.current = {') && source.includes('data-knowledge-row'),
    'detail return remembers the row key and scroll position for focus restoration')
  console.log('ok   stale source/filter replies are ignored and detail return preserves source, filter and position')
}

try {
  await verifySourcePaging()
  await verifyFailureRetentionAndRetry()
  await verifyEmptyLastPageBackoff()
  await verifyStaleResponsesAndDetailReturn()
  console.log('knowledge paging behavior passed')
} catch (error) {
  console.error('FAIL knowledge paging behavior:', error.stack || error)
  process.exitCode = 1
}
