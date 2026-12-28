import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const source = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8');
const patched = source
  .replace('__SAKER_ICONS__', 'function ChatIcon(){ return null; }')
  .replace('var SAKER_WB_CSS = __SAKER_WB_CSS__;', 'var SAKER_WB_CSS = "";')
  .replace('var SAKER_DESIGN_CSS = __SAKER_DESIGN_CSS__;', 'var SAKER_DESIGN_CSS = "";')
  .replace('function api(endpoint, payload) {', 'function api(endpoint, payload) { return globalThis.__TestApi(endpoint, payload);')
  .replace('module.exports = { name:', 'globalThis.__UiTestExports = { ExecutionModeChip, ExecutionModeEntry, ChatHeroPromptEntry, confirmedNonBlankSession, UsageRow, EvidenceProgress, TargetRotationCard, taskStatusLabel, RoleProgressStrip, WorkerSummary, ChatSetup, SakerKnowledgePage }; module.exports = { name:');

class Hooks {
  constructor() { this.cells = []; this.cursor = 0; this.pending = []; }
  useState(initial) {
    const index = this.cursor++;
    if (!(index in this.cells)) this.cells[index] = { value: typeof initial === 'function' ? initial() : initial };
    return [this.cells[index].value, next => {
      this.cells[index].value = typeof next === 'function' ? next(this.cells[index].value) : next;
    }];
  }
  useRef(initial) {
    const index = this.cursor++;
    if (!(index in this.cells)) this.cells[index] = { ref: { current: initial } };
    return this.cells[index].ref;
  }
  useEffect(effect, deps) {
    const index = this.cursor++;
    const previous = this.cells[index];
    const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length
      || deps.some((value, i) => !Object.is(value, previous.deps[i]));
    if (!changed) return;
    this.pending.push(() => {
      if (previous && typeof previous.cleanup === 'function') previous.cleanup();
      const cleanup = effect();
      this.cells[index] = { deps: deps ? deps.slice() : null, cleanup: typeof cleanup === 'function' ? cleanup : null };
    });
  }
  useCallback(fn) { return fn; }
  render(component, props) {
    this.cursor = 0;
    this.pending = [];
    const tree = component(props);
    const effects = this.pending;
    this.pending = [];
    for (const run of effects) run();
    return tree;
  }
  unmount() {
    for (const cell of this.cells) if (cell && typeof cell.cleanup === 'function') cell.cleanup();
  }
}

let activeHooks = null;
const ReactStub = {
  Component: class {},
  Fragment: 'fragment',
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false) }),
  useState: (...args) => activeHooks.useState(...args),
  useRef: (...args) => activeHooks.useRef(...args),
  useEffect: (...args) => activeHooks.useEffect(...args),
  useCallback: (...args) => activeHooks.useCallback(...args),
};

const listeners = new Map();
const windowStub = {
  innerWidth: 1280, innerHeight: 800, scrollX: 0, scrollY: 0,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  addEventListener(type, handler) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(handler); },
  removeEventListener(type, handler) { listeners.get(type)?.delete(handler); },
  dispatchEvent(event) { for (const handler of listeners.get(event.type) || []) handler(event); return true; },
  getComputedStyle: () => ({ overflowY: 'visible' }),
  __ModuleLoader__: { load(spec) { globalThis.__Factory = spec.factory; } },
};
const documentStub = {
  visibilityState: 'visible',
  addEventListener() {}, removeEventListener() {},
  querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
};
const sandbox = {
  console, JSON, Date, Math, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, Symbol,
  setTimeout, clearTimeout, setInterval, clearInterval,
  requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: id => clearTimeout(id),
  window: windowStub, document: documentStub, localStorage: windowStub.localStorage,
  CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  React: ReactStub, navigator: { clipboard: { writeText: async () => {} } },
  scopeContextFor: async () => ({}),
};
vm.createContext(sandbox);
vm.runInContext(patched, sandbox, { filename: 'saker-client-ui-r1-r6.js' });
const factory = globalThis.__Factory;
factory(name => { if (name === 'react') return ReactStub; throw new Error('unexpected module ' + name); });
const Ui = sandbox.__UiTestExports;

const flush = async (rounds = 6) => { for (let i = 0; i < rounds; i += 1) await Promise.resolve(); };
const nodes = (node, out = []) => {
  if (!node || typeof node !== 'object') return out;
  out.push(node);
  for (const child of node.children || []) nodes(child, out);
  return out;
};
const textOf = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : node && typeof node === 'object' ? (node.children || []).map(textOf).join('') : '';
const button = (tree, label) => nodes(tree).find(node => node.type === 'button' && textOf(node).trim() === label);
const selectByLabel = (tree, label) => nodes(tree).find(node => node.type === 'select' && node.props['aria-label'] === label);
const mount = (component, props) => {
  const hooks = new Hooks();
  const render = () => { activeHooks = hooks; return hooks.render(component, props); };
  const tree = render();
  return { hooks, render, tree };
};

let failed = 0;
async function test(name, work) {
  try { await work(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)); }
}

await test('R3 execution mode shows reading, failure retry, confirmed value and readback mismatch', async () => {
  let pendingStatus = null;
  let handler = () => new Promise(resolve => { pendingStatus = resolve; });
  sandbox.__TestApi = async (endpoint, payload) => handler(endpoint, payload);
  const chip = mount(Ui.ExecutionModeChip, { sessionId: 'mode-a' });
  let tree = chip.render();
  let text = textOf(tree);
  assert(text.includes('读取中'));
  assert(!text.includes('普通') && !text.includes('协作'));
  pendingStatus({ ok: true, executionMode: 'normal', policy: { policyRev: 1 },
    settingsView: { settingsRevision: 4 } });
  await flush();
  tree = chip.render();
  assert.equal(selectByLabel(tree, '执行模式').props.value, 'normal');
  assert(textOf(tree).includes('普通'));

  handler = async endpoint => {
    if (endpoint === 'task.status') throw new Error('offline');
    throw new Error('unexpected ' + endpoint);
  };
  const failing = mount(Ui.ExecutionModeChip, { sessionId: 'mode-b' });
  await flush();
  let failTree = failing.render();
  assert(textOf(failTree).includes('读取失败'));
  const retry = button(failTree, '重试');
  assert(retry, 'initial read failure exposes retry');
  handler = async endpoint => {
    if (endpoint === 'task.status') return { ok: true, executionMode: 'collaborative', policy: { policyRev: 2 } };
    throw new Error('unexpected ' + endpoint);
  };
  retry.props.onClick();
  failTree = failing.render();
  await flush();
  failTree = failing.render();
  assert.equal(selectByLabel(failTree, '执行模式').props.value, 'collaborative');

  let statusCalls = 0;
  handler = async endpoint => {
    if (endpoint === 'task.status') {
      statusCalls += 1;
      return { ok: true, executionMode: 'collaborative', policy: { policyRev: statusCalls === 1 ? 3 : 4 } };
    }
    if (endpoint === 'task.execution-mode') {
      return { ok: true, executionMode: 'collaborative', policy: { policyRev: 4 } };
    }
    throw new Error('unexpected ' + endpoint);
  };
  const conflicted = mount(Ui.ExecutionModeChip, { sessionId: 'mode-c' });
  await flush();
  tree = conflicted.render();
  assert.equal(selectByLabel(tree, '执行模式').props.value, 'collaborative');
  selectByLabel(tree, '执行模式').props.onChange({ target: { value: 'normal' } });
  tree = conflicted.render();
  await flush();
  tree = conflicted.render();
  assert.equal(selectByLabel(tree, '执行模式').props.value, 'collaborative');
  assert(textOf(tree).includes('未按预期生效'));
  assert(statusCalls >= 2, 'conflicting save response must independently read back task.status');
});

await test('R3 one execution mode seat exists across hero and input-left and unresolved presets render none', () => {
  const entry = (live, blank) => Ui.ExecutionModeEntry({
    sessionId: 'mode-slot', blank,
    useSessions: callback => callback({ byId: { 'mode-slot': live } }),
  });
  assert.equal(entry({ blank: true, agentPreset: 'pentest' }, true), null);
  assert.equal(entry({ blank: false, agentPreset: 'pentest' }, false).type.name, 'ExecutionModeChip');
  assert.equal(entry({ blank: false }, false), null, 'unresolved preset must not render a selector');
  const heroBlank = mount(Ui.ChatHeroPromptEntry, {
    session: { id: 'mode-slot', blank: true, agentPreset: 'pentest' },
    sessionId: 'mode-slot', blank: true, useProjection: () => 'pentest', inputActions: {},
  });
  assert(nodes(heroBlank.tree).some(node => node.type && node.type.name === 'ExecutionModeChip'));
  const heroStarted = mount(Ui.ChatHeroPromptEntry, {
    session: { id: 'mode-slot', blank: false, agentPreset: 'pentest' },
    sessionId: 'mode-slot', blank: false, useProjection: () => 'pentest', inputActions: {},
  });
  assert.equal(heroStarted.tree, null);
  assert(source.includes("window.addEventListener('saker-execution-mode-changed'"));
  assert(source.includes('publishExecutionMode('));
});

await test('F2 execution mode carries observed mode without coupling to background revisions', async () => {
  let modePayload = null;
  const makeView = (revision, enabled) => ({
    sessionId: 'settings-shared', rootSessionId: 'settings-shared', sceneId: 'free', roundId: 'settings-shared:0',
    phase: 'preparing', settingsRevision: revision, sceneRevision: 0,
    effective: {
      executionMode: 'normal',
      knowledge: {
        state: enabled ? 'on' : 'unset', enabled, available: true, globalAllowed: true, strategy: 'web-first',
        warning: enabled ? '' : '尚未选择是否允许本会话使用资料；未确认前不会自动读取。', needsConfirmation: !enabled,
        read: { model: { status: 'unknown' }, ui: { status: 'unknown' } },
      },
    },
    capabilities: {}, warnings: [],
  });
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'task.status') return { ok: true, executionMode: 'normal', settingsView: makeView(4, false) };
    if (endpoint === 'chat.settings') return { ok: true, settingsView: makeView(4, false) };
    if (endpoint === 'task.settings') return { ok: true, applied: true, noChange: false, settingsRevision: 5, settingsView: makeView(5, true) };
    if (endpoint === 'task.execution-mode') {
      modePayload = payload;
      return { ok: true, executionMode: 'collaborative', settingsView: makeView(5, true) };
    }
    if (endpoint === 'knowledge.status') return { ok: true, legacy: { available: true, status: 'ready', documents: 0 } };
    if (endpoint === 'knowledge.package-batches' || endpoint === 'knowledge.list') return { ok: true, rows: [], nextOffset: null, nextCursor: null, total: 0 };
    return { ok: true, rows: [] };
  };
  const chip = mount(Ui.ExecutionModeChip, { sessionId: 'settings-shared' });
  await flush();
  let chipTree = chip.render();
  assert.equal(selectByLabel(chipTree, '执行模式').props.value, 'normal');
  const page = mount(Ui.SakerKnowledgePage, {
    settingsMode: true, rootId: 'settings-shared', sessionLabel: 'demo', scopeReady: true, tick: 0,
  });
  let tree = page.render();
  await flush();
  tree = page.render();
  let box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料');
  assert(box, 'knowledge checkbox available');
  box.props.onChange({ target: { checked: true } });
  tree = page.render();
  const save = button(tree, '保存本会话资料偏好');
  save.props.onClick();
  tree = page.render();
  await flush();
  tree = page.render();
  chipTree = chip.render();
  selectByLabel(chipTree, '执行模式').props.onChange({ target: { value: 'collaborative' } });
  chip.render();
  await flush();
  assert(modePayload, 'execution mode request sent');
  assert.equal(modePayload.expectedExecutionMode, 'normal', 'mode switch carries the observed execution mode');
  assert.equal(modePayload.expectedPolicyRev, undefined, 'background planner revisions do not block mode switch');
  assert.equal(modePayload.expectedSettingsRevision, undefined, 'unrelated settings writes do not block mode switch');
  page.hooks.unmount();
  chip.hooks.unmount();
});

await test('R1 knowledge page exposes the real session permission switch and saves authoritative state', async () => {
  let savedPayload = null;
  const makeView = (revision, knowledge) => ({
    sessionId: 'knowledge-ui', rootSessionId: 'knowledge-ui', sceneId: 'free', roundId: 'knowledge-ui:0',
    phase: 'preparing', settingsRevision: revision, sceneRevision: 0,
    effective: { knowledge: { ...knowledge, read: { model: { status: 'unknown' }, ui: { status: 'unknown' } } } },
    capabilities: {}, warnings: [],
  });
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'chat.settings') return { ok: true, settingsView: makeView(2, {
      state: 'unset', enabled: false, available: true, globalAllowed: true, strategy: 'web-first',
      warning: '尚未选择是否允许本会话使用资料；未确认前不会自动读取。', needsConfirmation: true,
    }) };
    if (endpoint === 'task.settings') {
      savedPayload = payload;
      const enabled = payload.patch.knowledge.enabled === true;
      return { ok: true, applied: true, noChange: false, settingsRevision: 3,
        settingsView: makeView(3, { state: enabled ? 'on' : 'off', enabled, available: true, globalAllowed: true,
          strategy: 'knowledge-first', warning: '', needsConfirmation: false }) };
    }
    if (endpoint === 'knowledge.status') return { ok: true, bundleCount: 0, publicCount: 0, projectCount: 0,
      legacy: { available: true, status: 'ready', documents: 0 } };
    if (endpoint === 'knowledge.package-batches') return { ok: true, rows: [], nextCursor: null };
    if (endpoint === 'knowledge.list') return { ok: true, rows: [], nextOffset: null, total: 0 };
    return { ok: true, rows: [] };
  };
  const page = mount(Ui.SakerKnowledgePage, { settingsMode: true, rootId: 'knowledge-ui',
    sessionLabel: 'demo', scopeReady: true, tick: 0 });
  await flush();
  let tree = page.render();
  let box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料');
  assert(box, 'knowledge page must expose the permission checkbox');
  assert.equal(box.props.checked, false);
  let pageText = textOf(tree);
  assert(pageText.includes('尚未明确选择'));
  assert(pageText.includes('不可读取'));
  box.props.onChange({ target: { checked: true } });
  tree = page.render();
  const order = nodes(tree).find(node => node.type === 'select' && node.props['aria-label'] === '资料查询顺序');
  assert(order, 'strategy selector is separate from permission');
  order.props.onChange({ target: { value: 'knowledge-first' } });
  tree = page.render();
  const save = button(tree, '保存本会话资料偏好');
  assert(save, 'knowledge page has a dedicated save action');
  save.props.onClick();
  tree = page.render();
  await flush();
  tree = page.render();
  assert(savedPayload && savedPayload.patch.knowledge.enabled === true);
  assert.equal(savedPayload.patch.knowledge.strategy, 'knowledge-first');
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料');
  assert.equal(box.props.checked, true);
  assert(textOf(tree).includes('已保存本会话资料权限'));
  assert.equal(box.props.disabled, false, 'permission checkbox must be usable again after a successful save');
  const saveAgain = button(tree, '保存本会话资料偏好');
  assert(saveAgain && saveAgain.props.disabled === false, 'save action must be usable again after a successful save');
  box.props.onChange({ target: { checked: false } });
  tree = page.render();
  button(tree, '保存本会话资料偏好').props.onClick();
  tree = page.render();
  await flush();
  tree = page.render();
  assert.equal(savedPayload.patch.knowledge.enabled, false);
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料');
  assert.equal(box.props.checked, false);
  assert(textOf(tree).includes('已保存本会话资料权限'));
  page.hooks.unmount();
});

await test('R5 usage states distinguish failure/not-applicable, round from session, limits and stale diagnostics', async () => {
  let usageCalls = 0;
  sandbox.__TestApi = async (endpoint) => {
    if (endpoint === 'usage.get') {
      usageCalls += 1;
      if (usageCalls === 1) throw new Error('read usage offline');
      return {
        ok: true, configured: true, roundApplicable: true, roundId: 'r:1', snapshotAt: 101,
        operations: { used: 0, budget: 0 }, unmetered: { used: 0, budget: null },
        receipts: { total: 0 }, localTools: { used: 0 }, elapsedSeconds: 5,
        roundCost: { modelCalls: 1, unknownUsageCalls: 0, totalTokens: 7, sessions: [],
          usageBreakdown: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
          billing: { status: 'unknown', reason: '金额未核实：缺少账单样本' } },
        sessionCost: { modelCalls: 3, unknownUsageCalls: 0, totalTokens: 37, sessions: [] },
        layers: { knowledge: { allowed: false, available: true, provided: 0, called: 0, returned: 0, referenced: null },
          tools: { called: 0, returned: 0, referenced: null }, mcp: { status: 'unknown', servers: [] } },
      };
    }
    if (endpoint === 'diagnostics.request') throw new Error('diagnostics offline');
    throw new Error('unexpected ' + endpoint);
  };
  const row = mount(Ui.UsageRow, { sessionId: 'usage-a' });
  await flush();
  let tree = row.render();
  assert(textOf(tree).includes('读取用量失败'));
  const retry = button(tree, '重试');
  assert(retry);
  retry.props.onClick();
  tree = row.render();
  await flush();
  tree = row.render();
  let text = textOf(tree);
  assert(text.includes('本轮用量：模型调用 1'));
  assert(text.includes('会话累计：模型调用 3'));
  assert(text.includes('37 tokens'));
  assert(text.includes('工具调用 0/0'));
  assert(text.includes('未计量 0/不限'));
  const details = button(tree, '明细');
  details.props.onClick();
  tree = row.render();
  await flush();
  tree = row.render();
  text = textOf(tree);
  assert(text.includes('读取模型输入分项失败'));
  assert(!text.includes('正在刷新模型输入分项'));
  assert(text.includes('本轮用量：模型调用 1'));
  assert(text.includes('金额未核实'));

  let firstDiag, secondDiag;
  let diagCalls = 0;
  sandbox.__TestApi = async endpoint => {
    if (endpoint === 'usage.get') return {
      ok: true, configured: true, roundApplicable: true, snapshotAt: 202,
      operations: { used: 0, budget: 5 }, unmetered: { used: 0, budget: null },
      roundCost: { modelCalls: 4, unknownUsageCalls: 1, totalTokens: 15, sessions: [] },
      sessionCost: { modelCalls: 4, unknownUsageCalls: 1, totalTokens: 15, sessions: [] },
      layers: { knowledge: {}, tools: {}, mcp: { status: 'unknown', servers: [] } },
    };
    if (endpoint === 'diagnostics.request') {
      diagCalls += 1;
      return new Promise(resolve => { if (diagCalls === 1) firstDiag = resolve; else secondDiag = resolve; });
    }
    throw new Error('unexpected ' + endpoint);
  };
  const stale = mount(Ui.UsageRow, { sessionId: 'usage-b' });
  await flush();
  tree = stale.render();
  text = textOf(tree);
  assert(text.includes('模型调用 4（1 次用量未知）'));
  assert(text.includes('已知 15 tokens'));
  button(tree, '明细').props.onClick();
  tree = stale.render();
  button(tree, '收起明细').props.onClick();
  tree = stale.render();
  button(tree, '明细').props.onClick();
  tree = stale.render();
  secondDiag({ ok: true, at: '2026-12-22T01:00:00.000Z', items: [{ name: 'b', label: '工具定义', bytes: 23 }], total: 23, note: '单位是 UTF-8 字节' });
  await flush();
  tree = stale.render();
  firstDiag({ ok: true, at: '2026-12-22T00:00:00.000Z', items: [{ name: 'a', label: '工具定义', bytes: 11 }], total: 11, note: '单位是 UTF-8 字节' });
  await flush();
  tree = stale.render();
  assert(textOf(tree).includes('23 字节'));
  assert(!textOf(tree).includes('11 字节'));
});

await test('R5 empty progress and long target queues stay unknown, labelled and bounded', () => {
  const progress = Ui.EvidenceProgress({ planner: {} });
  const progressText = textOf(progress);
  assert(progressText.includes('回执 未知'));
  assert(!progressText.includes('回执 0'));
  const targets = Array.from({ length: 9 }, (_, i) => ({ targetId: 't' + i, target: 'https://t' + i + '.test',
    state: i === 1 ? 'active' : i === 2 ? 'strange' : 'queued', reason: '' }));
  const rotationText = textOf(Ui.TargetRotationCard({ planner: { targetRotation: { currentTarget: 'https://t0.test', targets } } }));
  assert(rotationText.includes('进行中'));
  assert(rotationText.includes('未知'));
  assert(rotationText.includes('另有 1 个目标未展开'));
});

await test('R6 status labels separate reply from task and remove internal revision wording', () => {
  assert.match(Ui.taskStatusLabel({ phase: 'running', agentRunning: false }, {}), /本条回复已完成.*任务仍在运行/);
  assert.match(Ui.taskStatusLabel({ phase: 'running', agentRunning: true }, {}), /本条回复生成中.*任务进行中/);
  assert.equal(Ui.taskStatusLabel({ phase: 'paused', stopState: { requested: true, label: '停止待确认' } }, {}), '停止待确认');
  const roleText = textOf(Ui.RoleProgressStrip({ planner: { status: '执行中' } }));
  assert(roleText.includes('任务：执行中'));
  const workerText = textOf(Ui.WorkerSummary({ planner: { workers: { active: 2 }, planner: { revision: 9 } } }));
  assert(workerText.includes('进行中 2'));
  assert(!workerText.includes('修订'));
  assert(!source.includes('规划修订'));
  assert(!source.includes('回执修订'));
  assert(source.includes('overflow-wrap:anywhere'));
  assert(source.includes('max-height:none'));
  assert(source.includes('.dsh-chat-task-detail-body>*{flex:0 0 auto;min-width:0}'));
});

function knowledgeView(sessionId, revision, knowledge) {
  return { sessionId, rootSessionId: sessionId, sceneId: 'free', roundId: sessionId + ':0',
    phase: 'preparing', settingsRevision: revision, sceneRevision: 0,
    effective: { knowledge: { ...knowledge, read: { model: { status: 'unknown' }, ui: { status: 'unknown' } } } },
    capabilities: {}, warnings: [] };
}

await test('F1 lost knowledge preference response is reconciled from result query and current state', async () => {
  let committed = false
  let saveCalls = 0
  let resultCalls = 0
  let currentCalls = 0
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'chat.settings') {
      currentCalls += 1
      return { ok: true, settingsView: knowledgeView('f1', committed ? 3 : 2, committed
        ? { state: 'on', enabled: true, available: true, globalAllowed: true, strategy: 'web-first', warning: '', needsConfirmation: false }
        : { state: 'off', enabled: false, available: true, globalAllowed: true, strategy: 'web-first', warning: '', needsConfirmation: false }) }
    }
    if (endpoint === 'task.settings') {
      saveCalls += 1
      committed = true
      throw new Error('connection dropped after commit')
    }
    if (endpoint === 'task.settings-result') {
      resultCalls += 1
      return { ok: true, status: 'committed', requestId: payload.requestId,
        settingsView: knowledgeView('f1', 3, { state: 'on', enabled: true, available: true, globalAllowed: true, strategy: 'web-first' }) }
    }
    if (endpoint === 'knowledge.status') return { ok: true, legacy: { available: true, documents: 0 } }
    if (endpoint === 'knowledge.list' || endpoint === 'knowledge.package-batches') return { ok: true, rows: [], nextOffset: null, nextCursor: null, total: 0 }
    return { ok: true, rows: [] }
  }
  const page = mount(Ui.SakerKnowledgePage, { settingsMode: true, rootId: 'f1', sessionLabel: 'f1', scopeReady: true, tick: 0 })
  await flush(12)
  let tree = page.render()
  let box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, false)
  box.props.onChange({ target: { checked: true } })
  tree = page.render()
  button(tree, '保存本会话资料偏好').props.onClick()
  await flush(20)
  tree = page.render()
  assert.equal(saveCalls, 1, 'a lost response must not be retried as a second write')
  assert.equal(resultCalls, 1, 'the saved request id is queried')
  assert(currentCalls >= 2, 'current authoritative settings are read back independently')
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, true)
  assert(!textOf(tree).includes('未生效'))
  assert(/已核对/.test(textOf(tree)))

  // Reverse direction: server committed off, response lost; page must show off, not allowed.
  committed = true
  let save2 = 0
  let result2 = 0
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'chat.settings') return { ok: true, settingsView: knowledgeView('f1b', committed ? 3 : 2, committed
      ? { state: 'off', enabled: false, available: true, globalAllowed: true, strategy: 'knowledge-first', warning: '', needsConfirmation: false }
      : { state: 'on', enabled: true, available: true, globalAllowed: true, strategy: 'knowledge-first', warning: '', needsConfirmation: false }) }
    if (endpoint === 'task.settings') { save2 += 1; committed = true; throw new Error('lost response') }
    if (endpoint === 'task.settings-result') { result2 += 1; return { ok: true, status: 'committed', requestId: payload.requestId,
      settingsView: knowledgeView('f1b', 3, { state: 'off', enabled: false, available: true, globalAllowed: true, strategy: 'knowledge-first' }) } }
    if (endpoint === 'knowledge.status') return { ok: true, legacy: { available: true, documents: 0 } }
    if (endpoint === 'knowledge.list' || endpoint === 'knowledge.package-batches') return { ok: true, rows: [], nextOffset: null, nextCursor: null, total: 0 }
    return { ok: true, rows: [] }
  }
  committed = false
  const reverse = mount(Ui.SakerKnowledgePage, { settingsMode: true, rootId: 'f1b', sessionLabel: 'f1b', scopeReady: true, tick: 0 })
  await flush(12)
  tree = reverse.render()
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, true)
  box.props.onChange({ target: { checked: false } })
  tree = reverse.render()
  button(tree, '保存本会话资料偏好').props.onClick()
  await flush(20)
  tree = reverse.render()
  assert.equal(save2, 1); assert.equal(result2, 1)
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, false)
  assert(textOf(tree).includes('当前有效权限：不可读取'))
  page.hooks.unmount(); reverse.hooks.unmount()
})

await test('F1 unverified readback stays "result pending", never claims off or success', async () => {
  let committed = false
  sandbox.__TestApi = async (endpoint) => {
    if (endpoint === 'chat.settings') {
      if (!committed) return { ok: true, settingsView: knowledgeView('f1c', 2, { state: 'on', enabled: true, available: true, globalAllowed: true, strategy: 'web-first' }) }
      throw new Error('settings read offline')
    }
    if (endpoint === 'task.settings') { committed = true; throw new Error('lost response') }
    if (endpoint === 'task.settings-result') throw new Error('result lookup offline')
    if (endpoint === 'knowledge.status') return { ok: true, legacy: { available: true, documents: 0 } }
    if (endpoint === 'knowledge.list' || endpoint === 'knowledge.package-batches') return { ok: true, rows: [], nextOffset: null, nextCursor: null, total: 0 }
    return { ok: true, rows: [] }
  }
  const page = mount(Ui.SakerKnowledgePage, { settingsMode: true, rootId: 'f1c', sessionLabel: 'f1c', scopeReady: true, tick: 0 })
  await flush(12)
  let tree = page.render()
  let box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, true)
  box.props.onChange({ target: { checked: false } })
  tree = page.render()
  button(tree, '保存本会话资料偏好').props.onClick()
  await flush(20)
  tree = page.render()
  const text = textOf(tree)
  assert(text.includes('结果待核对'))
  assert(text.includes('不能确认资料读取已关闭'))
  assert(text.includes('上次确认值'))
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.disabled, true)
  assert(text.includes('核对保存结果'))
  page.hooks.unmount()
})

await test('F2 execution mode lost response reads back actual value, no resubmit; unknown on failed readback', async () => {
  let committed = false
  let writes = 0
  let statusCalls = 0
  sandbox.__TestApi = async (endpoint) => {
    if (endpoint === 'task.status') {
      statusCalls += 1
      if (committed && statusCalls >= 2) return { ok: true, executionMode: 'collaborative', policy: { policyRev: 4 }, settingsView: { settingsRevision: 4 } }
      return { ok: true, executionMode: 'normal', policy: { policyRev: 1 }, settingsView: { settingsRevision: 1 } }
    }
    if (endpoint === 'task.execution-mode') { writes += 1; committed = true; throw new Error('response lost after commit') }
    throw new Error('unexpected ' + endpoint)
  }
  const chip = mount(Ui.ExecutionModeChip, { sessionId: 'f2' })
  await flush()
  let tree = chip.render()
  selectByLabel(tree, '执行模式').props.onChange({ target: { value: 'collaborative' } })
  tree = chip.render()
  await flush(20)
  tree = chip.render()
  assert.equal(writes, 1, 'no automatic second write')
  assert.equal(selectByLabel(tree, '执行模式').props.value, 'collaborative')
  assert(!textOf(tree).includes('结果待核对'))
  assert(!textOf(tree).includes('未生效'))

  let modeWrites = 0
  let readCount = 0
  sandbox.__TestApi = async (endpoint) => {
    if (endpoint === 'task.status') {
      readCount += 1
      if (readCount === 1) return { ok: true, executionMode: 'normal', policy: { policyRev: 1 } }
      throw new Error('status read offline')
    }
    if (endpoint === 'task.execution-mode') { modeWrites += 1; throw new Error('response lost') }
    throw new Error('unexpected ' + endpoint)
  }
  const unknown = mount(Ui.ExecutionModeChip, { sessionId: 'f2b' })
  await flush()
  tree = unknown.render()
  selectByLabel(tree, '执行模式').props.onChange({ target: { value: 'collaborative' } })
  tree = unknown.render()
  await flush(20)
  tree = unknown.render()
  assert.equal(modeWrites, 1)
  assert(textOf(tree).includes('状态未知'))
  assert(textOf(tree).includes('结果待核对'))
  assert(!textOf(tree).includes('未按预期生效'))
  chip.hooks.unmount(); unknown.hooks.unmount()
})

await test('F3 switching knowledge sessions never renders the previous session permission while B loads', async () => {
  const resolversA = []
  let resolveB
  const calls = []
  sandbox.__TestApi = async (endpoint, payload) => {
    if (endpoint === 'chat.settings') {
      calls.push(payload.sessionId)
      return new Promise(resolve => {
        if (payload.sessionId === 'f3-a') resolversA.push(resolve)
        else if (payload.sessionId === 'f3-b') resolveB = resolve
      })
    }
    if (endpoint === 'knowledge.status') return { ok: true, legacy: { available: true, documents: 0 } }
    if (endpoint === 'knowledge.list' || endpoint === 'knowledge.package-batches') return { ok: true, rows: [], nextOffset: null, nextCursor: null, total: 0 }
    return { ok: true, rows: [] }
  }
  const props = { settingsMode: true, rootId: 'f3-a', sessionLabel: 'A', scopeReady: true, tick: 0 }
  const page = mount(Ui.SakerKnowledgePage, props)
  await flush(12)
  resolversA.shift()({ ok: true, settingsView: knowledgeView('f3-a', 2, { state: 'on', enabled: true, available: true, globalAllowed: true, strategy: 'web-first' }) })
  await flush(12)
  let tree = page.render()
  let box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, true)
  props.tick = 1
  tree = page.render()
  await flush(4)
  assert.equal(resolversA.length, 1, 'the second A request is still outstanding')
  const lateA = resolversA.shift()
  props.rootId = 'f3-b'
  tree = page.render()
  tree = page.render()
  await flush(4)
  // Before B's request resolves the previous A snapshot is hidden.
  assert.equal(nodes(tree).some(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料'), false)
  assert(textOf(tree).includes('正在读取资料权限'))
  assert(!textOf(tree).includes('当前有效权限：可读取'))
  resolveB({ ok: true, settingsView: knowledgeView('f3-b', 2, { state: 'off', enabled: false, available: true, globalAllowed: true, strategy: 'web-first' }) })
  await flush(12)
  tree = page.render()
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, false)
  assert(textOf(tree).includes('当前有效权限：不可读取'))
  // The independent outstanding request for A finishes last and must not overwrite B.
  lateA({ ok: true, settingsView: knowledgeView('f3-a', 3, { state: 'on', enabled: true, available: true, globalAllowed: true, strategy: 'web-first' }) })
  await flush(6)
  tree = page.render()
  box = nodes(tree).find(node => node.type === 'input' && node.props['aria-label'] === '允许本会话使用资料')
  assert.equal(box.props.checked, false)
  assert(textOf(tree).includes('当前有效权限：不可读取'))
  page.hooks.unmount()
})

console.log(failed ? `\n${failed} UI R3/R5/R6/F checks failed` : '\nUI R3/R5/R6/F checks passed');
process.exit(failed ? 1 : 0);
