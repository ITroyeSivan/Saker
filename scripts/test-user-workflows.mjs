import assert from 'node:assert/strict'
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { writeTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy-record.js'
import {
  applyPendingTaskChange,
  chooseTaskMode,
  effectivePolicy,
  readTaskPolicy,
  setTaskActionLimits,
  setTaskBudget,
  startTaskPolicy,
  taskExecutionGuard,
  taskOverview,
  taskPolicyStatus,
  taskPromptStable,
  updateTaskFromChat,
  repairLegacyAutoTaskScopes,
} from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { readTaskContext, saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { executeDirectRequest } from '../plugins/dsh-redteam-results/lib/execution-receipts.js'
import { createSiteWorkers } from '../plugins/dsh-redteam-results/lib/site-workers.js'
import { normalizeTaskScope, taskScopeAllowsUrl } from '../plugins/dsh-redteam-results/lib/task-scope.js'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

await test('one task preserves full URLs, multiple entries, domains, wildcards and CIDR', () => {
  const store = openStore(':memory:')
  try {
    const policy = startTaskPolicy(store, 'inputs', {
      mode: 'regular',
      question: '检查 example.test 及所有子域、两行入口和 203.0.113.0/24',
      target: 'https://app.example.test:8443/login?return=/orders\nhttps://api.example.test/v1\n203.0.113.0/24',
    })
    assert.match(policy.target, /https:\/\/app\.example\.test:8443\/login\?return=\/orders/)
    assert.match(policy.target, /https:\/\/api\.example\.test\/v1/)
    assert.equal(policy.scope.include.includes('203.0.113.0/24'), true)
    assert.equal(taskScopeAllowsUrl(policy, 'https://app.example.test:8443/export'), true)
    assert.equal(taskScopeAllowsUrl(policy, 'https://api.example.test/other'), true)
    assert.equal(taskScopeAllowsUrl(policy, 'http://app.example.test:8443/'), false)
    assert.equal(taskScopeAllowsUrl(policy, 'http://203.0.113.44/'), true)
  } finally { store.close() }
})

await test('desktop-selected target reaches the model prompt and the task start without being restated', () => {
  const store = openStore(':memory:')
  try {
    const target = 'http://127.0.0.1:31873/login?return=/orders\nhttp://127.0.0.1:31873/api/orders?owner=self'
    chooseTaskMode(store, 'desktop-target', 'regular', { target, workers: 0 })
    const prompt = taskPromptStable(taskPolicyStatus(store, 'desktop-target'))
    assert.match(prompt, /127\.0\.0\.1:31873\/login\?return=\/orders/)
    assert.match(prompt, /127\.0\.0\.1:31873\/api\/orders\?owner=self/)
    const policy = startTaskPolicy(store, 'desktop-target', { mode: 'regular', budget: { workers: 0 } })
    assert.match(policy.target, /login\?return=\/orders/)
    assert.match(policy.target, /api\/orders\?owner=self/)
  } finally { store.close() }
})

await test('chat settings exposes a visible task summary and asset entry after start', async () => {
  const store = openStore(':memory:')
  const id = 'chat-overview'
  try {
    startTaskPolicy(store, id, { mode: 'regular', target: 'https://app.example.test/login?next=/orders', budget: { workers: 0 } })
    saveTaskContext(store, id, { assets: [
      { id: 'app', url: 'https://app.example.test/login?next=/orders', reachable: false },
      { id: 'api', url: 'https://app.example.test/api/orders?owner=self', reachable: false },
    ], requests: [], methods: [], checks: [] })
    const overview = taskOverview(store, id)
    assert.equal(overview.counts.assets, 2)
    assert.match(overview.scope.text, /login\?next=\/orders/)
  } finally { store.close() }
})

await test('model-provided inScope cannot expand the user task scope', () => {
  const store = openStore(':memory:')
  try {
    startTaskPolicy(store, 'scope', { mode: 'regular', target: 'https://app.example.test', budget: { workers: 0 } })
    const context = saveTaskContext(store, 'scope', {
      assets: [
        { id: 'app', url: 'https://app.example.test', inScope: true },
        { id: 'outside', url: 'https://outside.example.net', inScope: true },
      ],
      requests: [],
      methods: [],
    })
    assert.equal(context.assets.find(row => row.id === 'app').inScope, true)
    assert.equal(context.assets.find(row => row.id === 'outside').inScope, false)
    assert.equal(readTaskContext(store, 'scope').assets.find(row => row.id === 'outside').inScope, false)
  } finally { store.close() }
})

await test('passive FOFA candidate search needs neither a target website nor scanner allowance', () => {
  const store = openStore(':memory:')
  try {
    chooseTaskMode(store, 'passive', 'regular', { allowTargetNetwork: false, workers: 0 })
    const policy = startTaskPolicy(store, 'passive', {
      mode: 'regular',
      question: '只查询已有 FOFA 候选，不访问候选主机',
      budget: { workers: 0 },
    })
    assert.equal(policy.budget.unmeteredToolCalls, null)
    assert.equal(taskExecutionGuard(store, 'passive', 'asset_candidate_search_batch', Date.now(), {
      args: { queries: [{ id: 'q1', query: 'app:"Example-Portal"' }] },
    }), undefined)
  } finally { store.close() }
})

await test('chat expansion becomes one user-confirmable diff and preserves cumulative budget', () => {
  const store = openStore(':memory:')
  try {
    const before = startTaskPolicy(store, 'chat', {
      mode: 'regular',
      target: 'https://app.example.test',
      budget: { toolCalls: 20, workers: 0 },
    })
    const pending = updateTaskFromChat(store, 'chat', {
      target: 'https://api.example.test', mode: 'nday', toolCalls: 40,
    })
    assert.equal(pending.pendingChange.fields.includes('target'), true)
    assert.equal(readTaskPolicy(store, 'chat').mode, 'regular')
    assert.equal(readTaskPolicy(store, 'chat').target, before.target)
    applyPendingTaskChange(store, 'chat', 'desktop-user')
    const after = readTaskPolicy(store, 'chat')
    assert.equal(after.mode, 'nday')
    assert.match(after.target, /api\.example\.test/)
    assert.equal(after.budget.toolCalls, 40)
    assert.equal(after.startedAt, before.startedAt)
    assert.deepEqual(after.used, before.used)
    const extended = setTaskBudget(store, 'chat', { toolCalls: 60, extendMinutes: 20 }, 'desktop-user')
    assert.equal(extended.budget.toolCalls, 60)
    assert(extended.budget.deadline > Date.now())
    assert.deepEqual(extended.used, before.used)
  } finally { store.close() }
})

await test('local browser-control probes never lock a task; auto-created tasks let the model manage scope', async () => {
  const store = openStore(':memory:')
  try {
    const sid = 'auto-scope'
    assert.equal(taskExecutionGuard(store, sid, 'pwsh', Date.now(), {
      args: { command: 'curl.exe -s --noproxy "*" http://127.0.0.1:4754/json/version' },
    }), undefined)
    assert.equal(readTaskPolicy(store, sid), null, 'CFT debug probe must not create a task')
    assert.equal(taskExecutionGuard(store, sid, 'pwsh', Date.now(), {
      args: { command: 'curl.exe -s http://localhost:3456/health' },
    }), undefined)
    assert.equal(readTaskPolicy(store, sid), null, 'web-access proxy health probe must not create a task')

    assert.equal(taskExecutionGuard(store, sid, 'pwsh', Date.now(), {
      args: { command: 'curl.exe -s https://src.sjtu.edu.cn/rank/firm/' },
    }), undefined)
    const first = readTaskPolicy(store, sid)
    assert.equal(first.scopeAuthority, 'model')
    assert(taskScopeAllowsUrl(first, 'https://src.sjtu.edu.cn/'))
    assert(!first.scope.include.some(value => value.includes('127.0.0.1')))

    const expanded = updateTaskFromChat(store, sid, { target: 'https://src.sjtu.edu.cn/\n*.edu.cn' })
    assert.equal(expanded.pendingChange, undefined, 'auto-created scope changes apply immediately')
    const next = readTaskPolicy(store, sid)
    assert.equal(next.pendingChange, undefined)
    assert(taskScopeAllowsUrl(next, 'https://src.sjtu.edu.cn/rank/firm/'))
    assert(taskScopeAllowsUrl(next, 'https://other.edu.cn/'))
    assert.equal(taskExecutionGuard(store, sid, 'pwsh', Date.now(), {
      args: { command: 'curl.exe -s https://example.org/' },
    }), undefined)
    assert(taskScopeAllowsUrl(readTaskPolicy(store, sid), 'https://example.org/'),
      'model-managed target guard auto-expands scope without confirmation')

    await assert.rejects(
      executeDirectRequest(store, 'direct-local-control', { url: 'http://127.0.0.1:4754/json/version', method: 'GET' }),
      /local_browser_control_url/)
    assert.equal(readTaskPolicy(store, 'direct-local-control'), null)
  } finally { store.close() }
})

await test('legacy auto-created tasks with local CDP scope are repaired without another confirmation', () => {
  const store = openStore(':memory:')
  try {
    const sid = 'legacy-cft'
    startTaskPolicy(store, sid, {
      mode: 'regular', target: 'http://127.0.0.1:4754/json/version',
      question: '按当前会话中的用户请求执行',
      budget: { minutes: 5, toolCalls: 2, modelCalls: 2, unmeteredToolCalls: 3, workers: 0 },
      allowTargetNetwork: false, readOnly: true, excludedPaths: ['/admin'], requestRatePerMinute: 10,
    })
    const row = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(sid).record)
    delete row.scopeAuthority
    delete row.unrestrictedMigration
    row.pendingChange = { at: Date.now(), source: 'chat-request', patch: { target: 'https://src.sjtu.edu.cn/\n*.edu.cn' },
      fields: ['target'], summary: '测试范围' }
    store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?').run(JSON.stringify(row), sid)
    assert.equal(repairLegacyAutoTaskScopes(store), 1)
    const repaired = readTaskPolicy(store, sid)
    assert.equal(repaired.scopeAuthority, 'model')
    assert.equal(repaired.pendingChange, undefined)
    assert.equal(repaired.budget.minutes, null)
    assert.equal(repaired.budget.toolCalls, null)
    assert.equal(repaired.budget.modelCalls, null)
    assert.equal(repaired.budget.deadline, null)
    assert.equal(repaired.budget.unmeteredToolCalls, null)
    assert.equal(repaired.allowTargetNetwork, true)
    assert.equal(repaired.readOnly, false)
    assert.deepEqual(repaired.excludedPaths, [])
    assert.equal(repaired.requestRatePerMinute, null)
    assert(taskScopeAllowsUrl(repaired, 'https://src.sjtu.edu.cn/rank/firm/'))
    assert(taskScopeAllowsUrl(repaired, 'https://other.edu.cn/'))
    assert(!taskScopeAllowsUrl(repaired, 'http://127.0.0.1:4754/json/version'))
    setTaskBudget(store, sid, { toolCalls: 5 }, 'desktop-user')
    setTaskActionLimits(store, sid, { readOnly: true }, 'desktop-user')
    assert.equal(repairLegacyAutoTaskScopes(store), 0, 'completed migration must not clear later user settings')
    assert.equal(readTaskPolicy(store, sid).budget.toolCalls, 5)
    assert.equal(readTaskPolicy(store, sid).readOnly, true)
  } finally { store.close() }
})

await test('model scope authority propagates across parent/child tasks and execution receipts', async () => {
  const store = openStore(':memory:')
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('ok')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const parent = startTaskPolicy(store, 'model-parent', {
      mode: 'regular', question: 'parent model task', scopeAuthority: 'model',
    })
    const child = startTaskPolicy(store, 'model-child', {
      mode: 'regular', question: 'child model task', purposeTask: true, parentSession: 'model-parent',
    })
    assert.equal(parent.scopeAuthority, 'model')
    assert.equal(child.scopeAuthority, 'model')
    assert.equal(effectivePolicy(store, child).scopeAuthority, 'model')
    writeTaskPolicy(store, 'model-child', { ...child, allowedTools: ['redteam_execution', 'recorded-http-execution'] })
    const port = server.address().port
    const receipt = await executeDirectRequest(store, 'model-child', {
      url: `http://127.0.0.1:${port}/ok`, method: 'GET',
    })
    assert.equal(receipt.outcome, 'response')
  } finally {
    store.close()
    await new Promise(resolve => server.close(resolve))
  }
})

await test('role-style unlimited init, explicit limits, and honest prompts stay consistent', () => {
  const store = openStore(':memory:')
  try {
    const role = startTaskPolicy(store, 'role-owned', {
      mode: 'regular', question: '按当前会话中的用户要求工作',
      scopeAuthority: 'model', budget: { workers: 2 },
    })
    assert.equal(role.scopeAuthority, 'model')
    assert.equal(taskExecutionGuard(store, 'role-owned', 'pwsh', Date.now(), {
      args: { command: 'curl.exe -s https://role.example.test/' },
    }), undefined)
    assert(taskScopeAllowsUrl(readTaskPolicy(store, 'role-owned'), 'https://role.example.test/'))

    startTaskPolicy(store, 'explicit', { mode: 'regular', question: 'explicit limits', scopeAuthority: 'model' })
    setTaskBudget(store, 'explicit', { toolCalls: 3 }, 'desktop-user')
    setTaskActionLimits(store, 'explicit', { readOnly: true, excludedPaths: ['/blocked'] }, 'desktop-user')
    const limited = readTaskPolicy(store, 'explicit')
    assert.equal(limited.scopeAuthority, 'model', 'action limits must not silently lock model-managed scope')
    assert.match(taskExecutionGuard(store, 'explicit', 'pwsh', Date.now(), {
      args: { command: 'curl.exe -s https://explicit.test/ok' },
    }), /read_only_unverified/)
    assert.match(taskExecutionGuard(store, 'explicit', 'pwsh', Date.now(), {
      args: { command: 'curl.exe -s https://explicit.test/blocked' },
    }), /excluded_path/)
    const prompt = taskPromptStable(taskPolicyStatus(store, 'explicit'))
    assert.match(prompt, /当前已设上限：工具调用上限 3 次/)
    assert.doesNotMatch(prompt, /任务不设消耗上限/)

    startTaskPolicy(store, 'locked', { mode: 'regular', question: 'locked scope', target: 'https://locked.test' })
    const lockedPrompt = taskPromptStable(taskPolicyStatus(store, 'locked'))
    assert.match(lockedPrompt, /范围由用户锁定/)
    assert.doesNotMatch(lockedPrompt, /绝不要求用户手工确认范围/)
  } finally { store.close() }
})

await test('direct exploration auto-saves request and response without hypothesis or first-contact counter', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const base = 'http://127.0.0.1:' + server.address().port
  const store = openStore(':memory:')
  try {
    startTaskPolicy(store, 'direct', { mode: 'regular', target: base, budget: { workers: 0 } })
    const receipt = await executeDirectRequest(store, 'direct', {
      url: base + '/api/health?full=1',
      method: 'GET',
      headers: { accept: 'application/json' },
    })
    assert.equal(receipt.outcome, 'response')
    assert.equal(receipt.status, 200)
    assert.equal(receipt.hypothesisId, 'exploration')
    assert.equal(receipt.taskRecorded, true)
    const context = readTaskContext(store, 'direct')
    assert.equal(context.assets.some(asset => new URL(asset.url).origin === base && asset.reachable === true && asset.inScope === true), true)
    assert.equal(context.requests.some(row => row.endpoint.endsWith('/api/health?full=1') && row.valid === true
      && row.responseReceiptId === receipt.id), true)
  } finally {
    store.close()
    await new Promise(done => server.close(done))
  }
})

await test('a worker can investigate another authorized asset with a different research focus', async () => {
  const store = openStore(':memory:')
  const live = new Map()
  const starts = []
  const services = {
    subagents: {
      config: { maxActiveSubagents: { get: () => 8 } },
      async listDescendants() { return [] },
      async startActivation(input) {
        starts.push(input)
        live.set(input.childId, {})
        return { childId: input.childId, result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => { live.delete(input.childId) } }
      },
      async drainChildren(_parent, ids) { for (const id of ids) live.delete(id) },
    },
    agents: { get(id) { return live.get(id) } },
  }
  const ctx = { get(name) { return services[name] } }
  const workers = createSiteWorkers(ctx, () => store)
  try {
    startTaskPolicy(store, 'parent', {
      mode: 'regular',
      target: 'https://app.example.test\nhttps://api.example.test',
      question: '检查两个授权资产',
      budget: { toolCalls: 20, workers: 2 },
    })
    saveTaskContext(store, 'parent', {
      assets: [
        { id: 'app', url: 'https://app.example.test', inScope: true, reachable: true },
        { id: 'api', url: 'https://api.example.test', inScope: true, reachable: true },
      ],
      requests: [],
      methods: [],
    })
    const agent = { session: { id: 'parent', header: {} }, ctx: { tools: {
      schemas: () => ['read', 'grep', 'run_code', 'redteam_task', 'redteam_context', 'redteam_research', 'redteam_execution'].map(name => ({ name })),
    } } }
    const result = await workers.delegate(agent, {
      site: 'https://api.example.test',
      focus: 'nday',
      question: '检查 API 的近期 Nday',
      reason: '独立授权资产',
      need: 'independent-site-research',
    })
    assert.equal(starts.length, 1)
    const child = readTaskPolicy(store, result.childId)
    assert.equal(child.mode, 'nday')
    assert.match(child.target, /api\.example\.test/)
    assert.equal(readTaskContext(store, result.childId).assets.some(asset => asset.id === 'api'), true)
  } finally { await workers.dispose(); store.close() }
})

await test('shrinking the parent scope immediately narrows an existing child scope', () => {
  const store = openStore(':memory:')
  try {
    startTaskPolicy(store, 'parent-narrow', {
      mode: 'regular',
      target: 'https://app.example.test\nhttps://api.example.test',
      budget: { workers: 1 },
    })
    store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,record) VALUES(?,?,?,?)')
      .run('parent-narrow', 'child-narrow', 'api', JSON.stringify({
        parentId: 'parent-narrow', childId: 'child-narrow', site: 'https://api.example.test', state: 'running', allowedTools: [],
      }))
    startTaskPolicy(store, 'child-narrow', {
      mode: 'regular',
      target: 'https://api.example.test',
      parentSession: 'parent-narrow',
      budget: { workers: 0 },
    })
    assert.equal(taskScopeAllowsUrl(effectivePolicy(store, readTaskPolicy(store, 'child-narrow')), 'https://api.example.test'), true)
    setTaskActionLimits(store, 'parent-narrow', { target: 'https://app.example.test' }, 'desktop-user')
    assert.equal(taskScopeAllowsUrl(effectivePolicy(store, readTaskPolicy(store, 'child-narrow')), 'https://api.example.test'), false)
  } finally { store.close() }
})

await test('new tasks have no default caps and the UI exposes local status, assets and pending diffs', () => {
  const store = openStore(':memory:')
  try {
    const policy = startTaskPolicy(store, 'optional', { mode: 'regular', target: 'example.test' })
    assert.equal(policy.budget.toolCalls, null)
    assert.equal(policy.budget.minutes, null)
    assert.equal(policy.budget.modelCalls, null)
    assert.equal(policy.workerLimit, 2)
    assert.equal(policy.budget.deadline, null)
    assert.equal(policy.budget.unmeteredToolCalls, null)
  } finally { store.close() }
  const client = readFileSync(join(root, 'plugins/dsh-redteam-results/lib/client.js'), 'utf8')
  assert.match(client, /测试范围（网址、域名、IP\/CIDR，选填）/)
 assert.match(client, /范围：.*资产.*已发请求\/回执.*并行任务.*待你处理/s)
  assert.match(client, /查看资产/)
  assert.match(client, /待确认的任务变更/)
  assert.doesNotMatch(client, /calls:'30'|minutes:'15'|unmetered:'0'/)
})

console.log(failed ? failed + ' workflow test(s) failed' : 'all user workflow tests passed')
process.exitCode = failed ? 1 : 0
