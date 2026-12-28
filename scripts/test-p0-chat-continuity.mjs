import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runInNewContext } from 'node:vm'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-p0-chat-'))
process.env.DSH_HOME = home
const { openStore } = await import('../plugins/dsh-redteam-results/lib/store.js')
const results = await import('../plugins/dsh-redteam-results/lib/index.js')
const store = openStore(path.join(home, 'redteam-results', 'results.db'))

const sessionMap = new Map()
const disposers = []
const ctx = {
  sessions: { get: id => sessionMap.get(id) },
  agents: { get: () => undefined },
  systemPrompt: { section: () => {} },
  tools: { register: () => {}, guard: () => {} },
  on: () => {},
  effect: fn => {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
  },
  webServer: { register: () => () => {} },
}
results.apply(ctx)

let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log('ok   ' + name)
  } catch (error) {
    failed += 1
    console.log('FAIL ' + name + ': ' + (error.stack || error.message))
  }
}

await test('通用模式选择以宿主会话投影为准，旧 header 不覆盖新选择', async () => {
  sessionMap.set('projection-general', {
    id: 'projection-general',
    mode: 'pentest',
    header: { agentPreset: 'pentest' },
    projectionValues: { agentPreset: 'standard' },
  })
  const withAgentPresets = {
    ...ctx,
    agentPresets: {
      presetForSession: session => session.projectionValues?.agentPreset,
    },
  }
  const fromAgentPresets = await results.dispatch(withAgentPresets, store, 'scene.get', {
    sessionId: 'projection-general',
  })
  assert.equal(fromAgentPresets.ok, true)
  assert.equal(fromAgentPresets.saker, false, '通用对话的宿主投影必须覆盖创建时冻结的 pentest header')

  const withProjections = {
    ...ctx,
    sessionProjections: {
      snapshot: session => ({ values: { agentPreset: session.projectionValues?.agentPreset } }),
    },
  }
  const fromProjections = await results.dispatch(withProjections, store, 'scene.get', {
    sessionId: 'projection-general',
  })
  assert.equal(fromProjections.saker, false, 'sessionProjections 回退也必须读取当前投影')

  sessionMap.set('projection-saker', {
    id: 'projection-saker',
    header: { agentPreset: 'standard' },
    projectionValues: { agentPreset: 'pentest' },
  })
  const sakerView = await results.dispatch(withAgentPresets, store, 'scene.get', {
    sessionId: 'projection-saker',
  })
  assert.equal(sakerView.saker, true, '反向变化也必须跟随当前投影')
  assert.equal(sakerView.presetId, 'pentest')
})

const clientSource = fs.readFileSync(
  new URL('../plugins/dsh-redteam-results/lib/client.js', import.meta.url),
  'utf8',
)
const componentSource = clientSource.slice(
  clientSource.indexOf('function exampleTemplates('),
  clientSource.indexOf('function CheckedList('),
)
const wbCommandSource = clientSource.slice(
  clientSource.indexOf('function wbStableJson('),
  clientSource.indexOf('function wbQueryNotices('),
)

function harness(name, sessionId, props = {}, extras = {}) {
  const state = []
  const calls = []
  const effects = []
  const timers = []
  let cursor = 0
  const sandbox = {
    useState: value => {
      const index = cursor++
      if (!(index in state)) state[index] = value
      return [state[index], next => {
        state[index] = typeof next === 'function' ? next(state[index]) : next
      }]
    },
    useEffect: effect => effects.push(effect),
    setInterval: fn => {
      timers.push(fn)
      return timers.length
    },
    clearInterval: () => {},
    setTimeout: fn => {
      timers.push(fn)
      return timers.length
    },
    clearTimeout: () => {},
    useRef: initial => {
      const index = cursor++
      if (!(index in state)) state[index] = { current: initial }
      return state[index]
    },
    Btn: 'button',
    Detail: 'finding-detail',
    MODE_META: { pentest: {} },
    React: {
      Fragment: 'fragment',
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    },
    scopeContextFor: async () => ({}),
    api: async (endpoint, payload) => {
      calls.push([endpoint, payload])
      try {
        return await results.dispatch(ctx, store, endpoint, payload)
      } catch (error) {
        return { ok: false, error: error.message }
      }
    },
    ...extras,
  }
  sandbox.h = sandbox.React.createElement
  sandbox.STATUS_LABEL = { pending: '待验证', verified: '已验证' }
  runInNewContext(componentSource + ';' + wbCommandSource + '; this.component = ' + name, sandbox)
  function render() {
    cursor = 0
    effects.length = 0
    return sandbox.component({ sessionId, ...props })
  }
  return {
    calls,
    timers,
    render,
    mount: async () => {
      render()
      for (const effect of effects.slice()) effect()
      await new Promise(setImmediate)
    },
    runNextTimer: async () => {
      const fn = timers.shift()
      if (typeof fn === 'function') fn()
      await new Promise(setImmediate)
    },
  }
}

function treeContains(node, predicate) {
  if (!node || typeof node !== 'object') return false
  if (predicate(node)) return true
  if (Array.isArray(node.children)) return node.children.some(child => treeContains(child, predicate))
  return false
}

await test('首轮完成后续写不改写宿主 placeholder 文本节点', async () => {
  assert.equal(clientSource.includes('data-composer-placeholder'), false,
    '客户端不得直接读取或改写宿主 placeholder 节点')
  assert.equal(clientSource.includes('holder.textContent=text'), false,
    '客户端不得用 textContent 替换 React 管理的节点')

  const hostText = '发消息或创建任务, / 调用指令, @ 文件或对话'
  let textWrites = 0
  const holder = {
    get textContent() { return hostText },
    set textContent(_value) { textWrites += 1 },
  }
  const fakeDocument = {
    querySelectorAll(selector) {
      return selector.includes('data-composer-placeholder') ? [holder] : []
    },
  }
  sessionMap.set('placeholder-guard', { id: 'placeholder-guard', header: { agentPreset: 'pentest' } })
  const ui = harness('ChatSetup', 'placeholder-guard', { blank: false }, {
    document: fakeDocument,
    MutationObserver: function MutationObserver() {},
    window: {},
  })
  await ui.mount()
  assert.equal(textWrites, 0, 'ChatSetup 挂载后不能改写宿主 placeholder 的文本节点')
})

await test('新会话输入区保持挂载，首轮前后都返回 Saker 输入区', async () => {
  const entryStart = clientSource.indexOf('function ChatSetupEntry(')
  const entryEnd = clientSource.indexOf('function ChatHeroPromptEntry(', entryStart)
  assert.ok(entryStart >= 0 && entryEnd > entryStart, 'ChatSetupEntry 必须存在')
  const sandbox = {
    React: { createElement: (type, props) => ({ type, props }) },
    ChatSetup: 'ChatSetup',
  }
  runInNewContext(
    clientSource.slice(entryStart, entryEnd) + '; this.component = ChatSetupEntry;',
    sandbox,
  )
  const blank = sandbox.component({
    sessionId: 'new-session',
    blank: true,
    useProjection: () => 'pentest',
  })
  assert.equal(blank.type, 'ChatSetup', '新会话（blank）必须挂载输入区')
  const afterFirstSend = sandbox.component({
    sessionId: 'new-session',
    blank: false,
    useProjection: () => 'pentest',
  })
  assert.equal(afterFirstSend.type, 'ChatSetup', '首轮发送后必须继续挂载输入区')
  assert.equal(sandbox.component({
    sessionId: 'general-session',
    blank: true,
    useProjection: () => 'standard',
  }), null, '通用对话不得挂载 Saker 专属输入区')
})

await test('ChatSetup 遇到会话装载瞬态 400 自动重试并在成功后清除错误', async () => {
  sessionMap.set('transient-session', {
    id: 'transient-session',
    header: { agentPreset: 'standard' },
    projectionValues: { agentPreset: 'standard' },
  })
  let chatSettingsCalls = 0
  const ui = harness('ChatSetup', 'transient-session', { blank: false, preset: 'standard' }, {
    api: async (endpoint, payload) => {
      if (endpoint === 'chat.settings') {
        chatSettingsCalls += 1
        if (chatSettingsCalls === 1) throw Error('请选择当前可用的会话')
      }
      return results.dispatch(ctx, store, endpoint, payload)
    },
  })
  await ui.mount()
  const first = ui.render()
  assert.equal(treeContains(first, node => node.props?.className === 'dsh-chat-error'), false,
    '会话装载瞬态 400 不得立刻显示为红色聊天错误')
  assert.ok(ui.timers.length > 0, '瞬态会话错误必须安排自动重试')
  for (let index = 0; index < 3 && chatSettingsCalls < 2; index += 1) await ui.runNextTimer()
  assert.ok(chatSettingsCalls >= 2, '重试必须重新请求 chat.settings')
  const recovered = ui.render()
  assert.equal(treeContains(recovered, node => node.props?.className === 'dsh-chat-error'),
    false, '会话恢复后不得残留旧错误')
})

for (const dispose of disposers.reverse()) {
  try { dispose() } catch {}
}
if (failed > 0) {
  console.error(`${failed} P0 chat continuity test(s) failed`)
  process.exitCode = 1
}
