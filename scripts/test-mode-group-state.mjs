import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'plugins/dsh-mode-group/lib/client.js'), 'utf8')
  .replace('module.exports = { name:',
    'module.exports = { sceneController: sceneController, currentModeLabel: currentModeLabel, compactOptionLabel: compactOptionLabel, ' +
    'place: place, uniqueMethods: uniqueMethods, modeMatchesQuery: modeMatchesQuery, SceneChip: SceneChip, name:')
assert.match(source, /ArrowDown/)
assert.match(source, /compactOptionLabel/)
assert.match(source, /保存中 · /)
assert.match(source, /当前轮进行中，结束后可切换会话模式/)
assert.match(source, /event\.isComposing \|\| event\.keyCode === 229/)

let factory
let commandCount = 0
let createdSessions = 0
let lastCreateRequest = null
let delayedCommand = null
const methods = [{
  id: 'wish-review', ownerKey: 'builtin', title: 'Web 安全测试', version: 1, digest: 'wish-digest',
  ref: { kind: 'analysis-method', ownerKey: 'builtin', id: 'wish-review', version: 1, digest: 'wish-digest' },
}]
const state = {
  choice: { A: { mode: 'reference', methodRef: methods[0].ref }, B: { mode: 'recommend', methodRef: null } },
  revision: { A: 1, B: 1 },
  ignoreCommand: false,
  delayNextCommand: false,
  sceneSaker: true,
  rejectPreset: false,
  presetError: '',
}
let session = { id: 'A', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, async json() { return body } }
}
const context = {
  console, setTimeout, clearTimeout, Promise, Error, JSON, Date, Math,
  globalThis: {},
  document: { querySelector() { return null }, body: null },
  window: { __ModuleLoader__: { load(spec) { factory = spec.factory } }, dispatchEvent() {}, innerWidth: 1280, innerHeight: 600 },
}
context.fetch = async (url, options = {}) => {
  if (url.endsWith('/csrf')) return response(url.includes('/api/') ? 200 : 404, { token: 't' })
  const endpoint = String(url).split('/').pop()
  const request = JSON.parse(options.body || '{}')
  if (endpoint === 'scene.get') {
    return response(200, {
      ok: true, saker: session.agentPreset === 'pentest' && state.sceneSaker !== false,
      scene: { id: 'free' }, sceneId: 'free', presetId: session.agentPreset,
      canSwitchInPlace: true, task: { agentRunning: false },
    })
  }
  if (endpoint === 'workbench.query') {
    const sid = request.context.sessionId
    const choice = state.choice[sid] || { mode: 'recommend', methodRef: null }
    return response(200, {
      ok: true, data: methods, nextChoice: choice, activeSelection: null,
      selectionRevision: state.revision[sid] || 1, selectionLocked: false,
      selectedMethod: choice.mode === 'reference' ? methods[0] : null,
    })
  }
  if (endpoint === 'workbench.command') {
    commandCount += 1
    const sid = request.context.sessionId
    const body = request.payload || {}
    const nextRevision = (state.revision[sid] || 1) + (state.ignoreCommand ? 0 : 1)
    const selection = body.mode === 'recommend' ? { mode: 'recommend', methodRef: null }
      : { mode: 'reference', methodRef: body.methodRef }
    if (state.delayNextCommand) {
      state.delayNextCommand = false
      return new Promise(resolve => {
        delayedCommand = () => {
          if (!state.ignoreCommand) {
            state.choice[sid] = selection
            state.revision[sid] = nextRevision
          }
          resolve(response(200, { ok: true, result: { selection, revision: nextRevision } }))
        }
      })
    }
    if (!state.ignoreCommand) {
      state.choice[sid] = selection
      state.revision[sid] = nextRevision
    }
    return response(200, { ok: true, result: { selection, revision: nextRevision } })
  }
  return response(200, { ok: true })
}

vm.runInNewContext(source, context, { filename: 'plugins/dsh-mode-group/lib/client.js' })
const client = factory(id => {
  if (id === 'react') return { createElement() {}, Fragment: {}, useState() {}, useEffect() {}, useCallback() {}, useRef() {} }
  if (id === 'react-dom') return { createPortal(node) { return node } }
  throw new Error('unexpected module: ' + id)
})

function createSceneChipHarness(snapshot, interactions = {}) {
  let factoryRef
  let activeHooks = null
  let activeElement = null
  const listeners = new Map()
  const timers = []
  const documentRef = {
    getElementById() { return null },
    createElement() { return { style: {}, textContent: '', appendChild() {} } },
    head: { appendChild() {} },
    body: null,
    get activeElement() { return activeElement },
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) || []), fn]) },
    removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) || []).filter(item => item !== fn)) },
  }
  const windowRef = {
    innerWidth: 1280, innerHeight: 700,
    __ModuleLoader__: { load(spec) { factoryRef = spec.factory } },
    dispatchEvent() {},
  }
  const uiSandbox = {
    console, Promise, Error, JSON, Date, Math,
    setTimeout(fn) { timers.push(fn); return timers.length },
    clearTimeout() {},
    document: documentRef,
    window: windowRef,
    Event: class Event { constructor(type) { this.type = type } },
    CustomEvent: class CustomEvent extends Event { constructor(type, init) { super(type); this.detail = init?.detail } },
  }
  vm.runInNewContext(source, uiSandbox, { filename: 'plugins/dsh-mode-group/lib/client.js' })
  const React = {
    Fragment: Symbol.for('fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined) }
    },
    useState(initial) {
      if (!activeHooks) return [initial, () => {}]
      return activeHooks.useState(initial)
    },
    useEffect(effect, deps) { return activeHooks?.useEffect(effect, deps) },
    useRef(initial) { return activeHooks ? activeHooks.useRef(initial) : { current: initial } },
    useCallback(fn) { return fn },
  }
  const uiClient = factoryRef(id => {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal(node) { return node } }
    throw new Error('unexpected UI module: ' + id)
  })
  const handlers = new WeakMap()
  const subscriptions = new Set()
  const calls = { refresh: 0, select: 0, selectMethod: 0, retry: 0, reconcile: 0, original: 0 }
  let currentSnapshot = snapshot
  const ctl = {
    snap: () => currentSnapshot,
    subscribe(fn) { subscriptions.add(fn); return () => subscriptions.delete(fn) },
    refresh() { calls.refresh += 1; return Promise.resolve() },
    select(target) { calls.select += 1; return interactions.select ? interactions.select(target) : Promise.resolve(false) },
    selectMethod(option) { calls.selectMethod += 1; return interactions.selectMethod ? interactions.selectMethod(option) : Promise.resolve(false) },
    retryLast() { calls.retry += 1; return interactions.retryLast ? interactions.retryLast() : Promise.resolve(false) },
    reconcilePendingWrite() { calls.reconcile += 1; return interactions.reconcile ? interactions.reconcile() : Promise.resolve(false) },
    returnToOriginal() { calls.original += 1; return interactions.returnToOriginal ? interactions.returnToOriginal() : Promise.resolve(true) },
  }
  const slots = []
  const pendingEffects = []
  let cursor = 0
  let rootTree = null
  function makeHandle(node, parent) {
    const handle = {
      node, parent, children: [], style: { maxHeight: '' },
      offsetWidth: String(node?.props?.className || '').includes('dsh-mg-menu') ? 340 : 140,
      offsetHeight: String(node?.props?.className || '').includes('dsh-mg-menu') ? 390 : 40,
      focus() { activeElement = handle },
      getClientRects() { return [{}] },
      getBoundingClientRect() {
        return String(node?.props?.className || '').includes('dsh-mg-chip')
          ? { left: 180, right: 330, top: 500, bottom: 532 }
          : { left: 180, right: 520, top: 536, bottom: 926 }
      },
      contains(target) {
        return target === handle || handle.children.some(child => child.contains(target))
      },
      querySelectorAll(selector) {
        const out = []
        const wantButton = selector.includes('button')
        const enabledOnly = selector.includes(':not(:disabled)')
        const walk = item => {
          if (wantButton && item.node?.type === 'button' && (!enabledOnly || !item.node.props.disabled)) out.push(item)
          item.children.forEach(walk)
        }
        handle.children.forEach(walk)
        return out
      },
    }
    handlers.set(handle, node)
    if (node.props?.ref && typeof node.props.ref === 'object') node.props.ref.current = handle
    handle.children = node.type === '#text' ? [] : node.children.map(child => {
      const element = child && typeof child === 'object' ? child : { type: '#text', props: {}, children: [String(child)] }
      return makeHandle(element, handle)
    })
    return handle
  }
  activeHooks = {
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [slots[index].value, next => {
        const value = typeof next === 'function' ? next(slots[index].value) : next
        if (Object.is(slots[index].value, value)) return
        slots[index].value = value
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: initial }
      return slots[index]
    },
    useEffect(effect, deps) {
      const index = cursor++
      const previous = slots[index]
      const changed = !previous
        || !deps
        || !previous.deps
        || previous.deps.length !== deps.length
        || deps.some((value, depIndex) => !Object.is(value, previous.deps[depIndex]))
      slots[index] = { effect, deps: deps ? deps.slice() : null, cleanup: previous?.cleanup || null }
      if (changed) pendingEffects.push({ index, effect: slots[index].effect, cleanup: previous?.cleanup || null })
    },
  }
  function render() {
    cursor = 0
    pendingEffects.length = 0
    rootTree = { type: React.Fragment, props: {}, children: [uiClient.SceneChip({ ctl })] }
    const root = makeHandle(rootTree, null)
    return root
  }
  function flushEffects() {
    for (const entry of pendingEffects.splice(0)) {
      try { entry.cleanup?.() } catch { /* test cleanup */ }
      const cleanup = entry.effect()
      slots[entry.index].cleanup = typeof cleanup === 'function' ? cleanup : null
    }
  }
  function renderAndFlush() {
    const root = render()
    // Re-materialize after effects because mount effects may assign refs used by placement.
    flushEffects()
    return refsFromTree() || root
  }
  function refsFromTree() {
    cursor = 0
    // A second render with the same state does not reset effect slots; assignments are idempotent.
    const tree = uiClient.SceneChip({ ctl })
    rootTree = { type: React.Fragment, props: {}, children: [tree] }
    return makeHandle(rootTree, null)
  }
  function all(root) {
    const out = []
    const walk = item => { out.push(item); item.children.forEach(walk) }
    walk(root)
    return out
  }
  function text(node) {
    return node?.node?.type === '#text' ? node.node.children[0]
      : node.children.map(text).join('')
  }
  function listenersFor(type) { return listeners.get(type) || [] }
  function runTimers() { const copy = timers.splice(0); copy.forEach(fn => fn()) }
  return { ctl, calls, render: renderAndFlush, all, text, listenersFor, runTimers,
    get activeElement() { return activeElement }, setSnapshot(next) { currentSnapshot = next; subscriptions.forEach(fn => fn(currentSnapshot)) },
    find(root, predicate) { return all(root).find(handle => predicate(handle.node, handle)) },
    findAll(root, predicate) { return all(root).filter(handle => predicate(handle.node, handle)) },
  }
}
assert.equal(client.currentModeLabel({ methodReadError: 'timeout', methodLoaded: false }), '未读取 · 重试')
assert.equal(client.currentModeLabel({ methodLoaded: false }), '读取中…')
assert.match(client.compactOptionLabel('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'), /^ABCDEFGHIJKLMNOP…/)
const placed = { style: {}, offsetWidth: 340, offsetHeight: 390 }
client.place(placed, { getBoundingClientRect() { return { left: 100, right: 140, top: 520, bottom: 552 } } }, 'root')
assert.equal(placed.style.top, '126px')
assert.equal(placed.style.maxHeight, '512px')
assert.equal(placed.style.left, '100px')
const remote = {
  agentPresets: {
    list: async () => ({ ok: true, value: { presets: [{ id: 'standard', name: '通用对话' }, { id: 'pentest', name: 'Web 安全测试' }] } }),
    select: async (sessionId, preset) => {
      if (state.rejectPreset) return {
        ok: false,
        error: {
          code: state.presetError ? 'agent-preset/locked' : undefined,
          message: state.presetError || '宿主拒绝切换',
        },
      }
      if (session && session.id === sessionId) session = { ...session, agentPreset: preset }
      return { ok: true, value: preset }
    },
  },
}
const sessions = { list: { subscribe() { return () => {} } }, create: async request => {
  createdSessions += 1
  lastCreateRequest = request
  session = { id: 'new', agentPreset: request.agentPreset || 'pentest', blank: true, running: false, workspaceId: 'w1' }
  return 'new'
} }
const ctl = client.sceneController(remote, sessions, null, null, () => session)

await ctl.refresh()
assert.equal(ctl.snap().methodChoice.mode, 'reference')
const first = await ctl.selectMethod({ kind: 'method', method: methods[0] })
assert.equal(first, true)
assert.equal(commandCount, 0, 'selecting the already confirmed choice must not write')

state.choice.A = { mode: 'reference', methodRef: methods[0].ref }
state.revision.A = 5
await ctl.refresh()
state.ignoreCommand = true
const staleReadback = await ctl.selectMethod({ kind: 'recommend' })
assert.equal(staleReadback, false)
assert.match(String(ctl.snap().methodError || ''), /切换未完成|回读/)
assert.equal(ctl.snap().methodChoice.mode, 'reference')
state.ignoreCommand = false

session = { id: 'B', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }
await ctl.refresh()
assert.equal(ctl.snap().methodChoice.mode, 'recommend')
session = { id: 'A', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }
await ctl.refresh()
state.choice.A = { mode: 'reference', methodRef: methods[0].ref }
state.revision.A = 7
await ctl.refresh()
state.delayNextCommand = true
const late = ctl.selectMethod({ kind: 'recommend' })
await new Promise(resolve => setTimeout(resolve, 0))
session = { id: 'B', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }
await ctl.refresh()
session = { id: 'A', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }
await ctl.refresh()
assert(delayedCommand, 'the first command should still be pending')
delayedCommand()
const lateResult = await late
assert.equal(lateResult, false, 'a response from before the A→B→A switch must be ignored')
assert.equal(ctl.snap().methodChoice.mode, 'reference')
assert.equal(ctl.snap().methodRevision, 7)

state.sceneSaker = false
state.choice.C = { mode: 'reference', methodRef: methods[0].ref }
state.revision.C = 0
session = { id: 'C', agentPreset: 'pentest', blank: true, running: false, workspaceId: 'w1' }
await ctl.refresh()
assert.equal(ctl.snap().saker, false)
const blankSelection = await ctl.selectMethod({ kind: 'recommend' })
assert.equal(blankSelection, true, 'a blank Saker session must accept a method without switching sessions')
assert.equal(state.choice.C.mode, 'recommend')
assert.equal(ctl.snap().sessionId, 'C')
assert.equal(createdSessions, 0, 'blank Saker selection must not create a replacement session')

state.sceneSaker = true
state.choice.D = { mode: 'recommend', methodRef: null }
state.revision.D = 1
session = { id: 'D', agentPreset: 'standard', blank: true, running: false, workspaceId: 'w1' }
await ctl.refresh()
assert.equal(ctl.snap().currentPreset, 'standard')
const switchedFromGeneral = await ctl.selectMethod({ kind: 'recommend' })
assert.equal(switchedFromGeneral, true, 'choosing 智能判断 from 通用对话 must switch the current session in place')
assert.equal(createdSessions, 0, '通用对话 switch must not create a replacement session')
assert.equal(ctl.snap().sessionId, 'D')
assert.equal(ctl.snap().currentPreset, 'pentest')

state.sceneSaker = true
session = { id: 'E', agentPreset: 'pentest', blank: true, running: false, workspaceId: 'w1' }
await ctl.refresh()
const generalSwitch = await ctl.select('standard')
assert.equal(generalSwitch, true, 'general mode must apply on the same host session')
assert.equal(ctl.snap().busy, false, 'general mode switch must clear busy')
assert.equal(ctl.snap().currentPreset, 'standard')
assert.equal(ctl.snap().sessionId, 'E')
assert.equal(createdSessions, 0)

state.sceneSaker = true
session = { id: 'R', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }
await ctl.refresh()
state.rejectPreset = true
const rejectedSwitch = await ctl.select('standard')
assert.equal(rejectedSwitch, false)
assert.equal(ctl.snap().sessionId, 'R')
assert.match(String(ctl.snap().error || ''), /宿主拒绝切换/)
assert.equal(createdSessions, 0, 'a rejected mode switch must stay in the original session')
state.rejectPreset = false

state.sceneSaker = true
session = { id: 'L', agentPreset: 'standard', blank: false, running: false, workspaceId: 'w1' }
await ctl.refresh()
state.rejectPreset = true
state.presetError = 'This session has already started'
const lockedSwitch = await ctl.select('pentest')
assert.equal(lockedSwitch, false)
assert.equal(ctl.snap().sessionId, 'L')
assert.match(String(ctl.snap().error || ''), /宿主不允许再切换会话模式/)
assert.match(String(ctl.snap().error || ''), /原会话、历史、附件和草稿保持不变/)
assert.equal(createdSessions, 0, 'a host-locked mode switch must stay in the original session')
state.rejectPreset = false
state.presetError = ''

state.choice.W = { mode: 'recommend', methodRef: null }
state.revision.W = 1
session = { id: 'W', agentPreset: 'standard', blank: true, running: false, workspaceId: '' }
const workspaceCtl = client.sceneController(remote, sessions, null,
  { getSnapshot() { return { items: [{ workspaceId: 'workspace-default', sessionIds: ['W'] }] } } }, () => session)
await workspaceCtl.refresh()
assert.equal(await workspaceCtl.selectMethod({ kind: 'recommend' }), true)
assert.equal(createdSessions, 0, 'workspace-bound mode selection must stay in the same session')
assert.equal(workspaceCtl.snap().sessionId, 'W')
assert.equal(workspaceCtl.snap().currentPreset, 'pentest')
assert.equal(lastCreateRequest, null)

// A timed-out write must remain provisional: one write only, no speculative UI
// update, readback-only retry, and an explicit path back to the original session.
state.choice.T = { mode: 'reference', methodRef: methods[0].ref }
state.revision.T = 2
session = { id: 'T', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }
let openedSessionId = ''
const timedCtl = client.sceneController(remote, sessions, {
  openSession(id) { openedSessionId = id; session = { id, agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' } },
}, null, () => session, { commandTimeoutMs: 25 })
await timedCtl.refresh()
const writesBeforeTimeout = commandCount
state.delayNextCommand = true
const timedWrite = timedCtl.selectMethod({ kind: 'recommend' })
await new Promise(resolve => setTimeout(resolve, 45))
assert.equal(commandCount, writesBeforeTimeout + 1, 'timeout must not issue a second write')
assert.equal(timedCtl.snap().methodChoice.mode, 'reference', 'last confirmed choice must remain visible while commit is unknown')
assert.match(timedCtl.snap().methodError || '', /保存结果待确认/)
assert.equal(timedCtl.snap().pendingWrite.operation, 'method:recommend')
assert.equal(timedCtl.snap().pendingWrite.sourceSessionId, 'T')
assert(timedCtl.snap().pendingWrite.sessionId, 'T')

session = { id: 'U', agentPreset: 'pentest', blank: false, running: false, workspaceId: 'w1' }
await timedCtl.refresh()
assert.equal(timedCtl.snap().sessionId, 'U')
assert.equal(timedCtl.snap().pendingWrite.sourceSessionId, 'T')
assert.equal(timedCtl.snap().pendingWrite.sessionId, 'T',
  'pending receipt keeps original and target session context after navigation')
assert.equal(await timedCtl.returnToOriginal(), true)
assert.equal(openedSessionId, 'T')
assert.equal(timedCtl.snap().sessionId, 'T')

const writesBeforeRecheck = commandCount
assert.equal(await timedCtl.retryLast(), false, 'recheck before the delayed commit remains unconfirmed')
assert.equal(commandCount, writesBeforeRecheck, 'readback retry must not repeat the write')
assert.match(timedCtl.snap().methodError || '', /保存结果待确认/)
delayedCommand()
await new Promise(resolve => setTimeout(resolve, 10))
assert.equal(await timedCtl.retryLast(), true, 'late commit is adopted only after readback')
assert.equal(commandCount, writesBeforeRecheck, 'successful recheck must stay read-only')
assert.equal(timedCtl.snap().pendingWrite, null)
assert.equal(timedCtl.snap().methodChoice.mode, 'recommend')
await timedWrite

const repeated = [
  { id: 'same', ownerKey: 'builtin', title: '重复项', version: 1 },
  { id: 'same', ownerKey: 'builtin', title: '重复项', version: 2 },
  { id: 'same', ownerKey: 'personal', title: '个人同名', version: 1 },
]
assert.equal(client.uniqueMethods(repeated).length, 2, 'same effective method id must render once')
assert.equal(client.modeMatchesQuery(['Nday 适用性核查', '公告与版本核对'], '公告'), true)
assert.equal(client.modeMatchesQuery(['Nday 适用性核查', '公告与版本核对'], '不存在'), false)

const wishMethod = methods[0]
const ndayMethod = {
  id: 'nday-review', ownerKey: 'builtin', title: 'Nday 适用性核查', version: 1, digest: 'nday-digest',
  ref: { kind: 'analysis-method', ownerKey: 'builtin', id: 'nday-review', version: 1, digest: 'nday-digest' },
  guide: { useWhen: '公告范围与版本逐项核对' },
}
const personalWish = {
  id: 'wish-review', ownerKey: 'personal', title: 'Web 安全测试', version: 1, digest: 'personal-digest',
  ref: { kind: 'analysis-method', ownerKey: 'personal', id: 'wish-review', version: 1, digest: 'personal-digest' },
  guide: { useWhen: '个人复核流程' },
}
const ui = createSceneChipHarness({
  ready: true, currentPreset: 'pentest', currentScene: 'free', saker: true,
  presets: [{ id: 'standard', name: '通用对话' }, { id: 'pentest', name: 'Web 安全测试' }],
  methods: [wishMethod, ndayMethod, { ...ndayMethod, version: 2 }, personalWish],
  methodChoice: { mode: 'reference', methodRef: wishMethod.ref }, selectedMethod: wishMethod,
  methodLoaded: true, methodReadError: null, methodRevision: 2, currentSessionBlank: false,
  currentRunning: false, methodLocked: false, busy: false, methodBusy: false,
  pendingWrite: null, lastAttempt: null, sessionId: 'S', error: null, methodError: null,
})
let tree = ui.render()
let trigger = ui.find(tree, node => String(node.props?.className || '').includes('dsh-mg-chip'))
assert.ok(trigger, 'mode trigger must render')
trigger.node.props.onClick()
tree = ui.render()
ui.runTimers()
assert.equal(ui.activeElement?.node?.props?.['aria-label'], '搜索会话模式', 'opening the menu must focus the search field')
let search = ui.find(tree, node => node.type === 'input' && node.props?.['aria-label'] === '搜索会话模式')
assert.ok(search, 'menu must expose an accessible search field')

search.node.props.onChange({ target: { value: '不存在' } })
tree = ui.render()
assert.match(ui.text(tree), /没有匹配“不存在”的会话模式/)
assert.equal(ui.findAll(tree, node => node.props?.role === 'menuitemradio').length, 0,
  'an empty search must render no mode choices')

search = ui.find(tree, node => node.type === 'input' && node.props?.['aria-label'] === '搜索会话模式')
search.node.props.onChange({ target: { value: '' } })
tree = ui.render()
assert.equal(ui.findAll(tree, node => node.props?.role === 'menuitemradio').length, 5,
  'duplicate effective method ids must collapse while same-name personal and builtin methods stay distinct')
search = ui.find(tree, node => node.type === 'input' && node.props?.['aria-label'] === '搜索会话模式')
search.node.props.onChange({ target: { value: 'Nday' } })
tree = ui.render()
const ndayOptions = ui.findAll(tree, node => node.props?.role === 'menuitemradio')
assert.equal(ndayOptions.length, 1)
assert.match(ui.text(ndayOptions[0]), /Nday 适用性核查/)

search = ui.find(tree, node => node.type === 'input' && node.props?.['aria-label'] === '搜索会话模式')
search.node.props.onKeyDown({ key: 'Escape', isComposing: true, keyCode: 229, preventDefault() {} })
tree = ui.render()
assert.ok(ui.find(tree, node => String(node.props?.className || '').includes('dsh-mg-menu')),
  'IME-composing Escape must not dismiss the mode menu')
const keyListener = ui.listenersFor('keydown')[0]
assert.ok(keyListener, 'open menu must register keyboard navigation')
keyListener({ key: 'Escape', isComposing: true, keyCode: 229, target: search, preventDefault() {}, stopPropagation() {} })
tree = ui.render()
assert.ok(ui.find(tree, node => String(node.props?.className || '').includes('dsh-mg-menu')),
  'document-level IME Esc must also be ignored')
keyListener({ key: 'Escape', target: search, preventDefault() {}, stopPropagation() {} })
tree = ui.render()
ui.runTimers()
assert.equal(ui.find(tree, node => String(node.props?.className || '').includes('dsh-mg-menu')), undefined,
  'Escape must close the menu')
trigger = ui.find(tree, node => String(node.props?.className || '').includes('dsh-mg-chip'))
assert.equal(ui.activeElement, trigger, 'Escape must return focus to the trigger')

trigger.node.props.onKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} })
tree = ui.render()
ui.runTimers()
assert.match(ui.text(ui.activeElement), /通用对话/, 'ArrowDown must open and focus the first enabled option')
keyListener({ key: 'End', target: ui.activeElement, preventDefault() {}, stopPropagation() {} })
tree = ui.render()
assert.match(ui.text(ui.activeElement), /个人/, 'End must focus the last option')
const reopenedSearch = ui.find(tree, node => node.type === 'input' && node.props?.['aria-label'] === '搜索会话模式')
assert.equal(reopenedSearch.node.props.value, '', 'closing the menu must clear the local search query')

console.log('ok   session mode persistence, no-op selection, timeout receipt, readback, original-session return and A→B→A late reply guard')
