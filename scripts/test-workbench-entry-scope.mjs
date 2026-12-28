import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'

const store = openStore(':memory:')
const sessionId = 'session-scope-regression'
const workspaceId = 'workspace-scope-regression'
const session = { id: sessionId, workspaceId, cwd: 'E:\\scope-regression' }
const ctx = {
  get(name) {
    if (name === 'sessions') return { get: id => (id === sessionId ? session : null) }
    return null
  },
}

async function resolveScope() {
  const result = await dispatch(ctx, store, 'workbench.query', {
    kind: 'scope.resolve',
    context: { sessionId },
  })
  assert.equal(result.ok, true)
  return result.data
}

async function command(commandId, kind, scope, payload) {
  return dispatch(ctx, store, 'workbench.command', {
    commandId,
    kind,
    context: {
      sessionId,
      entrySessionId: sessionId,
      rootId: sessionId,
      scopeRevision: scope.scopeRevision,
    },
    payload,
  })
}

try {
  const beforeRoot = await resolveScope()
  assert.match(beforeRoot.scopeRevision, /^[a-f0-9]{64}$/)
  assert.equal(beforeRoot.projectKey.startsWith('workspace:'), true)

  const started = await command('scope-regression-root', 'root.start', beforeRoot, {
    taskKind: 'regular',
    target: 'https://scope-regression.example/',
    goal: '验证工作台入口 scopeRevision 与 rootProjectKey 使用同一算法',
  })
  assert.equal(started.ok, true)
  assert.equal(started.status, 'completed')

  const afterRoot = await resolveScope()
  assert.match(afterRoot.scopeRevision, /^[a-f0-9]{64}$/)
  assert.notEqual(afterRoot.scopeRevision, beforeRoot.scopeRevision)

  const recorded = await command('scope-regression-record', 'finding.record', afterRoot, {
    mode: 'pentest',
    title: '工作台入口 scope 回归发现',
    severity: 'high',
    target: 'https://scope-regression.example/',
  })
  assert.equal(recorded.ok, true)
  assert.equal(recorded.status, 'completed')
  const findingId = recorded.result.findingId
  assert.ok(findingId)

  const detail = await dispatch(ctx, store, 'workbench.query', {
    kind: 'findings.detail',
    context: { rootId: sessionId, findingId },
  })
  const findingRevision = detail.data.findingRevision
  const savedName = await command('scope-regression-name', 'finding.name.save', afterRoot, {
    findingId,
    requestId: 'scope-regression-name-request',
    expectedFindingRevision: findingRevision,
    expectedNameRevision: 0,
    name: {
      entity: '范围回归学院',
      system: '教务系统',
      location: '成绩导出功能',
      issueType: '信息泄露漏洞',
    },
  })
  assert.equal(savedName.ok, true)
  assert.equal(savedName.status, 'completed')

  await assert.rejects(() => command('scope-regression-stale', 'finding.name.save', beforeRoot, {
    findingId,
    requestId: 'scope-regression-stale-request',
    expectedFindingRevision: findingRevision,
    name: {
      entity: '不应保存',
      system: '教务系统',
      location: '成绩导出功能',
      issueType: '信息泄露漏洞',
    },
  }), error => error.code === 'SCOPE_MISMATCH')

  console.log('ok   workbench entry scope resolves current root revision and rejects stale revision')
} finally {
  store.close()
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')
const scopeStart = clientSource.indexOf('function scopeContextFor(')
const scopeEnd = clientSource.indexOf('\nfunction wbStableJson', scopeStart)
assert(scopeStart >= 0 && scopeEnd > scopeStart, 'client scopeContextFor source must remain extractable')

let revision = 0
const scopeContext = vm.createContext({
  scopeContextCache: {},
  api: async (endpoint, payload) => {
    assert.equal(endpoint, 'workbench.query')
    assert.equal(payload.kind, 'scope.resolve')
    revision += 1
    return {
      data: {
        projectKey: 'workspace:scope-regression',
        workspaceKey: 'workspace-key-scope-regression',
        scopeRevision: 'revision-' + revision,
      },
    }
  },
  Date,
  JSON,
  Promise,
  String,
})
vm.runInContext(clientSource.slice(scopeStart, scopeEnd), scopeContext)
const firstScope = await scopeContext.scopeContextFor(sessionId)
const secondScope = await scopeContext.scopeContextFor(sessionId)
assert.equal(firstScope.scopeRevision, 'revision-1')
assert.equal(secondScope.scopeRevision, 'revision-2', 'scope must be re-read after a server-side root change')

console.log('ok   scopeContextFor re-reads the server revision without stale cache')
