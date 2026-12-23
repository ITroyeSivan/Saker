import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { openStore, registerFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import { createRoleSpec } from '../plugins/dsh-redteam-results/lib/role-orchestration.js'
import { workbenchQuery, workbenchCommand } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { taskElapsed } from '../plugins/dsh-redteam-results/lib/task-duration.js'
import { updateTaskProgress, pauseTaskPolicy, resumeTaskPolicy, archiveTaskRound } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { ensureRoundScope } from '../plugins/dsh-redteam-results/lib/round-attribution.js'
import { writeFindingMeta } from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'

const store = openStore(':memory:')
let failed = 0
function hongKongDayKey(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date)
}
function hongKongTimestamp(dayKey, hour, minute) {
  const [year, month, day] = dayKey.split('-').map(Number)
  return Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0)
}
async function test(name, callback) {
  try { await callback(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

for (let index = 0; index < 120; index += 1) {
  const rootId = 'list-root-' + String(index).padStart(3, '0')
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://target-' + index + '.example', budget: { workers: 0 } })
  saveTaskContext(store, rootId, {
    assets: [{ id: 'asset-' + index, url: 'https://target-' + index + '.example', inScope: true, reachable: true }],
    requests: [{ id: 'request-' + index, endpoint: 'https://target-' + index + '.example/api/' + index, authContext: 'acct-' + index, valid: false, revision: 'r' + index }],
    checks: [], methods: [],
  })
  store.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(rootId, 'receipt-' + index,
    JSON.stringify({ request: 'GET https://target-' + index + '.example/api/' + index + ' HTTP/1.1', status: 200,
      completedAt: new Date().toISOString(), outcome: 'response', integrityValid: true,
      identity: { name: 'acct-' + index } }))
}
const firstRoot = 'list-root-000'
store.db.prepare('INSERT INTO findings(session_id,id,mode,evidence_level,title,summary,severity,status,target,evidence_refs,description,poc,impact,evidence,created_at,updated_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
  .run(firstRoot, 'F001', 'pentest', 'partial', 'Listed finding', 'find me', 'high', 'pending', 'https://target-0.example', '[]', 'd', 'p', 'i', 'e',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)
writeFindingMeta(store, firstRoot, 'F001', { sourceKind: 'formal', recordType: 'issue' })
createRoleSpec(store, firstRoot, { title: 'List role', objective: 'obj', responsibilities: 'resp', deliverable: 'deliver', scope: 'root', source: 'user' })
createRoleSpec(store, firstRoot, { roleId: readOnlyRoleId(), title: 'List role v2', objective: 'obj2', responsibilities: 'resp', deliverable: 'deliver', scope: 'root', source: 'user' })

function readOnlyRoleId() {
  return store.db.prepare('SELECT role_id FROM role_specs WHERE owner_session=? ORDER BY rowid DESC LIMIT 1').get(firstRoot)?.role_id
    || 'role-missing'
}

await test('roots.list: 20/50/100 paging reaches more than 50 records', () => {
  const first = workbenchQuery({}, store, { kind: 'roots.list', page: { limit: 20 } })
  assert.equal(first.page.total, 120)
  assert.equal(first.data.length, 20)
  assert.ok(first.page.nextCursor)
  const second = workbenchQuery({}, store, { kind: 'roots.list', page: { limit: 20, cursor: first.page.nextCursor } })
  assert.equal(second.data.length, 20)
  assert.notEqual(second.data[0].rootId, first.data[0].rootId)
  const hundred = workbenchQuery({}, store, { kind: 'roots.list', page: { limit: 100 } })
  assert.equal(hundred.data.length, 100)
})

await test('roots.list: text and state filters return the matching subset', () => {
  const text = workbenchQuery({}, store, { kind: 'roots.list', filter: { text: 'target-42.example' } })
  assert.equal(text.data.length, 1)
  assert.equal(text.data[0].rootId, 'list-root-042')
  const state = firstPageState()
  const filtered = workbenchQuery({}, store, { kind: 'roots.list', filter: { state } })
  assert.ok(filtered.data.length > 0)
  assert.ok(filtered.data.every(row => row.controlState === state))
})

await test('dashboard summary: severity, priority, activity and token projections share one read model', () => {
  const rootId = firstRoot
  const policy = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId)
  const roundAt = JSON.parse(policy.record).startedAt
  store.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)')
    .run('dashboard-usage-1', rootId, roundAt, rootId, 'settled', JSON.stringify({
      id: 'dashboard-usage-1', state: 'settled', at: Date.now() - 3600000,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 3 },
    }))
  const summary = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'Asia/Hong_Kong' } })
  assert.equal(summary.data.findingSeverities.total,
    summary.data.findingSeverities.groups.reduce((sum, group) => sum + group.total, 0))
  assert.equal(summary.data.priorityFindings.total, summary.data.pending)
  assert.equal(summary.data.priorityFindings.rows.some(row => row.findingId === 'F001'), true)
  assert.equal(summary.data.activityCounts.http.success2xx >= 1, true)
  assert.equal(summary.data.activityCounts.assets >= 1, true)
  assert.equal(summary.data.tokenUsage.timezone, 'Asia/Hong_Kong')
  assert.equal(summary.data.tokenUsage.available, true)
  assert.equal(summary.data.tokenUsage.totals.totalTokens, 128)
  assert.equal(summary.data.tokenUsage.settledUsageCount, 1)
  assert.equal(summary.data.runtimeStatus.hostAuthorization.status, 'host-managed')
  assert.equal(summary.data.runtimeStatus.internalTextService.status, 'not-verified')
  assert.equal(summary.data.runtimeStatus.optionalOnline.status, 'not-checked')
  assert.ok(['empty', 'available', 'unavailable'].includes(summary.data.runtimeStatus.localDocuments.status))
})

await test('dashboard context usage is metadata-only, field-driven and never guesses 128k', () => {
  const unknown = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
  assert.equal(unknown.data.contextUsage.status, 'unknown')
  assert.equal(unknown.data.contextUsage.window, null)
  assert.equal(unknown.data.contextUsage.compaction.observed, false)
  assert.equal(unknown.data.contextUsage.binding.selected, false)
  const event = { eventSource: 'host-compaction', eventId: 'compact-1', requestId: 'request-1',
    outcome: 'pending', reportedAt: '2026-12-15T12:00:00Z' }
  const usage = {
    sessionId: 'bound-session',
    window: 128000, reservedCompletion: 8192, effectiveThreshold: 54272, retainTarget: 19169,
    policySource: 'host-policy', modelVersion: 'fixture-model', eventSource: 'host-compaction',
    reportedAt: '2026-12-15T12:01:00Z', requestId: 'request-1',
    prompt: 'MUST NOT ECHO', rawMessages: ['private'],
    compactionEvents: [event, { ...event, outcome: 'completed' }],
  }
  const context = {
    sessions: { get: id => id === 'bound-session' ? { id, projectionValues: { contextUsage: usage } }
      : id === 'other-session' ? { id, projectionValues: { contextUsage: usage } } : undefined },
    agents: { get: () => undefined },
  }
  const observed = workbenchQuery(context, store, { kind: 'dashboard.summary', context: {
    timezone: 'UTC', sessionId: 'bound-session',
    contextUsage: { window: 128000, reservedCompletion: 0, effectiveThreshold: 999, retainTarget: 1 },
  } })
  assert.equal(observed.data.contextUsage.status, 'observed')
  assert.equal(observed.data.contextUsage.window, 128000)
  assert.equal(observed.data.contextUsage.compaction.count, 1)
  assert.equal(observed.data.contextUsage.compaction.events[0].outcome, 'completed')
  assert.equal(observed.data.contextUsage.binding.sessionId, 'bound-session')
  assert.equal(observed.data.contextUsage.binding.requestId, 'request-1')
  assert.equal(observed.data.contextUsage.binding.bound, true)
  assert.equal(JSON.stringify(observed.data.contextUsage).includes('MUST NOT ECHO'), false)
  assert.equal(JSON.stringify(observed.data.contextUsage).includes('rawMessages'), false)
  const spoofed = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'UTC',
    contextUsage: usage,
  } })
  assert.equal(spoofed.data.contextUsage.status, 'unknown',
    'a client-supplied capacity object without a bound host session must not be trusted')
  const invalidContext = {
    sessions: { get: id => id === 'invalid-session' ? { id, projectionValues: { contextUsage: {
      sessionId: 'invalid-session',
      window: 128000, reservedCompletion: 49981, effectiveThreshold: 12483, retainTarget: 12483,
      policySource: 'host-policy',
    } } } : undefined },
  }
  const invalid = workbenchQuery(invalidContext, store, { kind: 'dashboard.summary',
    context: { timezone: 'UTC', sessionId: 'invalid-session' } })
  assert.equal(invalid.data.contextUsage.status, 'invalid')
  assert.match(invalid.data.contextUsage.reason, /无法计算有效保留空间/)
  const mismatched = workbenchQuery(context, store, { kind: 'dashboard.summary',
    context: { timezone: 'UTC', sessionId: 'other-session' } })
  assert.equal(mismatched.data.contextUsage.status, 'unknown')
  assert.match(mismatched.data.contextUsage.binding.reason, /不匹配/)
})

await test('legacy severity values never become an invented formal grade: unrated and review stay explicit', () => {
  const legacyStore = openStore(':memory:')
  const rootId = 'legacy-severity-root'
  startTaskPolicy(legacyStore, rootId, { mode: 'regular', target: 'https://legacy.example', budget: { workers: 0 } })
  const insert = legacyStore.db.prepare(`INSERT INTO findings(session_id,id,mode,evidence_level,title,summary,severity,status,target,evidence_refs,description,poc,impact,evidence,created_at,updated_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  for (const [id, severity, seq] of [['F-H1', 'high', 1], ['F-H2', 'HIGH', 2], ['F-U1', 'legacy-grade', 3]]) {
    insert.run(rootId, id, 'pentest', 'confirmed', id, '', severity, 'verified', 'https://legacy.example', '[]', '', '', '', '',
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', seq)
  }
  const summary = workbenchQuery({}, legacyStore, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
  assert.equal(summary.data.findingSeverities.groups.find(group => group.severity === 'high').total, 0)
  assert.equal(summary.data.reviewSummary.states.review, 0)
  assert.equal(summary.data.reviewSummary.unverified, 3)
  const high = workbenchQuery({}, legacyStore, { kind: 'findings.list', filter: { severity: 'high' } })
  const unrated = workbenchQuery({}, legacyStore, { kind: 'findings.list', filter: { severity: 'unrated', source: 'all' } })
  const all = workbenchQuery({}, legacyStore, { kind: 'findings.list', filter: { source: 'all' } })
  assert.equal(all.summary.states.review, 3)
  assert.deepEqual(high.data.map(row => row.findingId), [])
  assert.deepEqual(unrated.data.map(row => row.findingId).sort(), ['F-H1', 'F-H2', 'F-U1'])
})

await test('dashboard token usage splits at the requested timezone day boundary', () => {
  const zoned = openStore(':memory:')
  try {
    startTaskPolicy(zoned, 'tz-root', { mode: 'regular', target: 'https://tz.example', budget: { workers: 0 } })
    const tzStartedAt = Number(JSON.parse(zoned.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get('tz-root').record).startedAt)
    const today = new Date()
    const todayKey = hongKongDayKey(today)
    const [year, month, day] = todayKey.split('-').map(Number)
    const beforeDay = new Date(Date.UTC(year, month - 1, day - 2)).toISOString().slice(0, 10)
    const afterDay = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10)
    const beforeAt = hongKongTimestamp(beforeDay, 23, 30)
    const afterAt = hongKongTimestamp(afterDay, 0, 30)
    const unknownAt = hongKongTimestamp(afterDay, 1, 0)
    const insert = zoned.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)')
    insert.run('tz-before', 'tz-root', tzStartedAt, 'tz-root', 'settled', JSON.stringify({
      id: 'tz-before', state: 'settled', at: beforeAt,
      usage: { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }))
    insert.run('tz-after', 'tz-root', tzStartedAt, 'tz-root', 'settled', JSON.stringify({
      id: 'tz-after', state: 'settled', at: afterAt,
      usage: { inputTokens: 20, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    }))
    insert.run('tz-unknown', 'tz-root', tzStartedAt, 'tz-root', 'unknown', JSON.stringify({
      id: 'tz-unknown', state: 'unknown', at: unknownAt,
    }))
    const summary = workbenchQuery({}, zoned, { kind: 'dashboard.summary', context: { timezone: 'Asia/Hong_Kong' } })
    const before = summary.data.tokenUsage.days.find(item => item.date === beforeDay)
    const after = summary.data.tokenUsage.days.find(item => item.date === afterDay)
    assert.equal(before.totalTokens, 10)
    assert.equal(after.totalTokens, 20)
    assert.equal(summary.data.tokenUsage.totals.totalTokens, 30)
    assert.equal(summary.data.tokenUsage.unknownCount, 1)
  } finally { zoned.close() }
})

await test('dashboard token usage follows the current and archived round scope', async () => {
  const scoped = openStore(':memory:')
  try {
    startTaskPolicy(scoped, 'scope-token-current', { mode: 'regular', target: 'https://scope-current.example', budget: { workers: 0 } })
    const current = JSON.parse(scoped.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get('scope-token-current').record)
    const currentAt = Number(current.startedAt)
    scoped.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)')
      .run('scope-current-call', 'scope-token-current', currentAt, 'scope-token-current', 'settled', JSON.stringify({
        id: 'scope-current-call', state: 'settled', at: Date.now() - 3600000,
        usage: { inputTokens: 60, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }))
    startTaskPolicy(scoped, 'scope-token-archived', { mode: 'regular', target: 'https://scope-archived.example', budget: { workers: 0 } })
    const archived = JSON.parse(scoped.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get('scope-token-archived').record)
    const archivedAt = Number(archived.startedAt)
    scoped.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)')
      .run('scope-archived-call', 'scope-token-archived', archivedAt, 'scope-token-archived', 'settled', JSON.stringify({
        id: 'scope-archived-call', state: 'settled', at: Date.now() - 3600000,
        usage: { inputTokens: 120, outputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0 },
      }))
    updateTaskProgress(scoped, 'scope-token-archived', { cancelled: true })
    archiveTaskRound(scoped, 'scope-token-archived', 'desktop-user', Date.now() + 1)
    const archivedRoundId = 'scope-token-archived:' + archivedAt
    const archivePreview = workbenchQuery({}, scoped, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [archivedRoundId] },
    })
    await workbenchCommand({}, scoped, {
      kind: 'round.manage', commandId: 'scope-token-archive', context: {},
      payload: { previewId: archivePreview.data.previewId, revision: archivePreview.data.revision },
    })
    const currentSummary = workbenchQuery({}, scoped, { kind: 'dashboard.summary', context: { timezone: 'Asia/Hong_Kong' } })
    assert.equal(currentSummary.data.tokenUsage.scope, 'current')
    assert.equal(currentSummary.data.tokenUsage.totals.totalTokens, 100)
    assert.equal(currentSummary.data.tokenUsage.outsideScopeCount, 1)
    const archivedSummary = workbenchQuery({}, scoped, {
      kind: 'dashboard.summary', context: { scope: 'archived', timezone: 'Asia/Hong_Kong' },
    })
    assert.equal(archivedSummary.data.tokenUsage.scope, 'archived')
    assert.equal(archivedSummary.data.tokenUsage.totals.totalTokens, 200)
    const allSummary = workbenchQuery({}, scoped, {
      kind: 'dashboard.summary', context: { scope: 'all', timezone: 'Asia/Hong_Kong' },
    })
    assert.equal(allSummary.data.tokenUsage.scope, 'all')
    assert.equal(allSummary.data.tokenUsage.totals.totalTokens, 300)
  } finally {
    scoped.close()
  }
})

await test('dashboard HTTP counts and traffic.list share visible-round attribution', async () => {
  const scoped = openStore(':memory:')
  try {
    const rootId = 'traffic-scope-root'
    const t0 = Date.now() - 1200000
    const t1 = t0 + 600000
    const insertReceipt = (id, requestId, at) => {
      scoped.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(rootId, id,
        JSON.stringify({ request: 'GET https://traffic-scope.example/' + id + ' HTTP/1.1', requestId,
          requestRevision: 'r1', status: 200, completedAt: new Date(at).toISOString(), outcome: 'response',
          integrityValid: true }))
    }
    startTaskPolicy(scoped, rootId, {
      mode: 'regular', target: 'https://traffic-scope.example',
      question: '旧轮次', budget: { workers: 0, minutes: 60 },
    }, t0)
    saveTaskContext(scoped, rootId, {
      assets: [], checks: [], methods: [],
      requests: [{ id: 'req-old', revision: 'r1', endpoint: 'https://traffic-scope.example/old',
        authContext: 'anonymous', valid: false }],
    })
    insertReceipt('receipt-old', 'req-old', t0 + 1000)
    updateTaskProgress(scoped, rootId, { cancelled: true })
    const oldRoundId = rootId + ':' + t0
    archiveTaskRound(scoped, rootId, 'desktop-user', t0 + 300000)
    const archivePreview = workbenchQuery({}, scoped, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [oldRoundId] },
    })
    await workbenchCommand({}, scoped, { kind: 'round.manage', commandId: 'traffic-scope-archive',
      context: {}, payload: { previewId: archivePreview.data.previewId, revision: archivePreview.data.revision } })
    startTaskPolicy(scoped, rootId, {
      mode: 'regular', target: 'https://traffic-scope.example',
      question: '当前轮次', budget: { workers: 0, minutes: 60 },
    }, t1)
    saveTaskContext(scoped, rootId, {
      assets: [], checks: [], methods: [],
      requests: [{ id: 'req-current', revision: 'r1', endpoint: 'https://traffic-scope.example/current',
        authContext: 'anonymous', valid: false }],
    })
    insertReceipt('receipt-current', 'req-current', t1 + 1000)
    insertReceipt('receipt-unknown', 'req-missing', t0 - 1000)

    const current = workbenchQuery({}, scoped, { kind: 'dashboard.summary', context: { scope: 'current' } })
    const currentList = workbenchQuery({}, scoped, { kind: 'traffic.list', context: { scope: 'current' }, page: { limit: 20 } })
    assert.equal(current.data.activityCounts.http.total, 1)
    assert.equal(currentList.page.total, 1)
    assert.equal(currentList.data[0].id, 'receipt-current')
    assert.equal(currentList.data[0].roundState, 'current')
    assert.equal(currentList.data[0].roundId, rootId + ':' + t1)
    assert.equal(currentList.snapshotId, current.data.activityCounts.http.snapshotId)
    assert.equal(currentList.sourceRevision, current.data.activityCounts.http.snapshotId)

    const archived = workbenchQuery({}, scoped, { kind: 'dashboard.summary', context: { scope: 'archived' } })
    const archivedList = workbenchQuery({}, scoped, { kind: 'traffic.list', context: { scope: 'archived' }, page: { limit: 20 } })
    assert.equal(archived.data.activityCounts.http.total, 1)
    assert.equal(archivedList.page.total, 1)
    assert.equal(archivedList.data[0].id, 'receipt-old')
    assert.equal(archivedList.data[0].roundState, 'archived')
    assert.equal(archivedList.data[0].roundId, oldRoundId)
    assert.equal(archivedList.snapshotId, archived.data.activityCounts.http.snapshotId)

    const all = workbenchQuery({}, scoped, { kind: 'dashboard.summary', context: { scope: 'all' } })
    const allList = workbenchQuery({}, scoped, { kind: 'traffic.list', context: { scope: 'all' }, page: { limit: 20 } })
    assert.equal(all.data.activityCounts.http.total, 3)
    assert.equal(allList.page.total, 3)
    assert.equal(allList.snapshotId, all.data.activityCounts.http.snapshotId)
    assert.deepEqual(allList.data.map(row => row.id).sort(), ['receipt-current', 'receipt-old', 'receipt-unknown'])
    assert.equal(allList.data.find(row => row.id === 'receipt-unknown').roundState, 'unknown')
    assert.equal(allList.data.find(row => row.id === 'receipt-unknown').roundId, '')
    const httpAll = all.data.activityCounts.http
    assert.equal(httpAll.current, 1)
    assert.equal(httpAll.archived, 1)
    assert.equal(httpAll.unassigned, 1)
    assert.equal(httpAll.current + httpAll.archived + httpAll.unassigned, httpAll.total)
    assert.equal(Object.values(httpAll.statusGroups).reduce((sum, value) => sum + value, 0), httpAll.total)
    assert.equal(typeof httpAll.snapshotId, 'string')
    assert.equal(typeof httpAll.filterDigest, 'string')
    assert.equal(httpAll.identityErrors, 0)
    const filtered = workbenchQuery({}, scoped, {
      kind: 'traffic.list', context: { scope: 'all' }, filter: { status: '200' }, page: { limit: 20 },
    })
    assert.equal(filtered.snapshotId, httpAll.snapshotId)
    assert.notEqual(filtered.filterDigest, httpAll.filterDigest)
  } finally {
    scoped.close()
  }
})

await test('A01: one shared request version resolves each receipt to one round', async () => {
  const scoped = openStore(':memory:')
  try {
    const rootId = 'traffic-shared-request-root'
    const t0 = Date.now() - 1200000
    const t1 = t0 + 600000
    const request = { id: 'req-shared', revision: 'r1', endpoint: 'https://shared.example/api',
      authContext: 'anonymous', valid: false }
    const insertReceipt = (id, at) => {
      scoped.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)').run(rootId, id,
        JSON.stringify({ request: 'GET https://shared.example/api HTTP/1.1', requestId: request.id,
          requestRevision: request.revision, status: 200, completedAt: new Date(at).toISOString(),
          outcome: 'response', integrityValid: true }))
    }
    startTaskPolicy(scoped, rootId, { mode: 'regular', target: 'https://shared.example',
      question: '共享请求旧轮', budget: { workers: 0, minutes: 60 } }, t0)
    saveTaskContext(scoped, rootId, { assets: [], checks: [], methods: [], requests: [request] })
    insertReceipt('receipt-old-shared', t0 + 1000)
    updateTaskProgress(scoped, rootId, { cancelled: true })
    const oldRoundId = rootId + ':' + t0
    archiveTaskRound(scoped, rootId, 'desktop-user', t0 + 300000)
    const archivePreview = workbenchQuery({}, scoped, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [oldRoundId] },
    })
    await workbenchCommand({}, scoped, { kind: 'round.manage', commandId: 'traffic-shared-archive',
      context: {}, payload: { previewId: archivePreview.data.previewId, revision: archivePreview.data.revision } })
    startTaskPolicy(scoped, rootId, { mode: 'regular', target: 'https://shared.example',
      question: '共享请求当前轮', budget: { workers: 0, minutes: 60 } }, t1)
    saveTaskContext(scoped, rootId, { assets: [], checks: [], methods: [], requests: [request] })
    insertReceipt('receipt-current-shared', t1 + 1000)
    insertReceipt('receipt-unknown-shared', t0 - 1000)

    const current = workbenchQuery({}, scoped, { kind: 'traffic.list', context: { scope: 'current' }, page: { limit: 20 } })
    const archived = workbenchQuery({}, scoped, { kind: 'traffic.list', context: { scope: 'archived' }, page: { limit: 20 } })
    const all = workbenchQuery({}, scoped, { kind: 'traffic.list', context: { scope: 'all' }, page: { limit: 20 } })
    const explicitOld = workbenchQuery({}, scoped, { kind: 'traffic.list',
      context: { rootId, roundId: oldRoundId }, page: { limit: 20 } })
    assert.deepEqual(current.data.map(row => row.id), ['receipt-current-shared'])
    assert.deepEqual(archived.data.map(row => row.id), ['receipt-old-shared'])
    assert.deepEqual(all.data.map(row => row.id).sort(),
      ['receipt-current-shared', 'receipt-old-shared', 'receipt-unknown-shared'])
    assert.deepEqual(explicitOld.data.map(row => ({ id: row.id, roundId: row.roundId })),
      [{ id: 'receipt-old-shared', roundId: oldRoundId }])
    assert.equal(new Set(all.data.filter(row => row.id !== 'receipt-unknown-shared').map(row => row.roundId)).size, 2)
  } finally {
    scoped.close()
  }
})

await test('A02: global assets.list uses the same visible-round ownership as explicit rounds', async () => {
  const scoped = openStore(':memory:')
  try {
    const rootId = 'assets-scope-root'
    const t0 = Date.now() - 1200000
    const t1 = t0 + 600000
    const addMaterial = (id, name) => scoped.db.prepare(
      'INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
      .run(rootId, id, 'local:' + id, 'digest-' + id, JSON.stringify({ id, name }))
    startTaskPolicy(scoped, rootId, { mode: 'regular', target: 'https://assets.example',
      question: '旧资产轮', budget: { workers: 0, minutes: 60 } }, t0)
    saveTaskContext(scoped, rootId, {
      assets: [{ id: 'asset-old', url: 'https://assets.example/old' }],
      requests: [{ id: 'request-old', revision: 'r1', endpoint: 'https://assets.example/old/api',
        authContext: 'anonymous', valid: false }],
      checks: [], methods: [],
    })
    addMaterial('material-old', 'old.txt')
    updateTaskProgress(scoped, rootId, { cancelled: true })
    const oldRoundId = rootId + ':' + t0
    archiveTaskRound(scoped, rootId, 'desktop-user', t0 + 300000)
    const archivePreview = workbenchQuery({}, scoped, {
      kind: 'manage.preview', context: { action: 'archive', rounds: [oldRoundId] },
    })
    await workbenchCommand({}, scoped, { kind: 'round.manage', commandId: 'assets-scope-archive',
      context: {}, payload: { previewId: archivePreview.data.previewId, revision: archivePreview.data.revision } })
    startTaskPolicy(scoped, rootId, { mode: 'regular', target: 'https://assets.example',
      question: '新资产轮', budget: { workers: 0, minutes: 60 } }, t1)
    saveTaskContext(scoped, rootId, {
      assets: [{ id: 'asset-current', url: 'https://assets.example/current' }],
      requests: [{ id: 'request-current', revision: 'r1', endpoint: 'https://assets.example/current/api',
        authContext: 'anonymous', valid: false }],
      checks: [], methods: [],
    })
    addMaterial('material-current', 'current.txt')
    scoped.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
      .run('orphan-root', 'material-orphan', 'local:orphan', 'digest-orphan',
        JSON.stringify({ id: 'material-orphan', name: 'orphan.txt' }))

    const current = workbenchQuery({}, scoped, { kind: 'assets.list', context: { scope: 'current' }, page: { limit: 100 } })
    const archived = workbenchQuery({}, scoped, { kind: 'assets.list', context: { scope: 'archived' }, page: { limit: 100 } })
    const all = workbenchQuery({}, scoped, { kind: 'assets.list', context: { scope: 'all' }, page: { limit: 100 } })
    assert.deepEqual(current.data.filter(row => row.kind !== 'check').map(row => row.id).sort(),
      ['asset-current', 'material-current', 'request-current'])
    assert.deepEqual(archived.data.filter(row => row.kind !== 'check').map(row => row.id).sort(),
      ['asset-old', 'material-old', 'request-old'])
    assert.deepEqual(all.data.map(row => row.id).sort(),
      ['asset-current', 'asset-old', 'material-current', 'material-old', 'material-orphan', 'request-current', 'request-old'])
    assert.equal(all.data.find(row => row.id === 'material-orphan').roundState, 'unknown')
    assert.equal(all.data.find(row => row.id === 'asset-old').roundId, oldRoundId)

    const explicitOld = workbenchQuery({}, scoped, { kind: 'assets.list',
      context: { rootId, roundId: oldRoundId }, page: { limit: 100 } })
    const explicitCurrent = workbenchQuery({}, scoped, { kind: 'assets.list',
      context: { rootId, roundId: rootId + ':' + t1 }, page: { limit: 100 } })
    const globalAsset = all.data.find(row => row.kind === 'asset' && row.id === 'asset-old')
    const roundAsset = explicitOld.data.find(row => row.kind === 'asset' && row.id === 'asset-old')
    assert.equal(globalAsset.roundId, roundAsset.roundId)
    assert.equal(globalAsset.objectVersion, roundAsset.objectVersion)
    assert.ok(explicitCurrent.data.some(row => row.kind === 'asset' && row.id === 'asset-current'))
  } finally {
    scoped.close()
  }
})

await test('A03: host archive and restore move task, attention and dashboard together', async () => {
  const scoped = openStore(':memory:')
  try {
    const rootId = 'attention-archive-root'
    const hostSessionId = 'host-attention-archive'
    startTaskPolicy(scoped, rootId, { mode: 'regular', target: 'https://attention.example',
      hostSessionId, question: '等待确认的归档任务', budget: { workers: 0, minutes: 60 } })
    const row = scoped.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId)
    const policy = JSON.parse(row.record)
    policy.awaitingConfirmation = { note: '等待用户选择下一步范围', recordedAt: Date.now() }
    scoped.db.prepare('UPDATE task_policy SET record=?,updated_at=? WHERE session_id=?')
      .run(JSON.stringify(policy), new Date().toISOString(), rootId)
    const archivedCtx = { root: { workspaceRegistry: { archivedSessionIds: [hostSessionId] } } }
    const restoredCtx = { root: { workspaceRegistry: { archivedSessionIds: [] } } }

    const archivedTasks = workbenchQuery(archivedCtx, scoped, { kind: 'roots.list',
      filter: { history: 'all', scope: 'archived' }, page: { limit: 50 } })
    assert.equal(archivedTasks.data.some(item => item.rootId === rootId), true)
    assert.equal(workbenchQuery(archivedCtx, scoped, { kind: 'attention.list',
      context: { scope: 'current' }, page: { limit: 50 } }).data.some(item => item.rootId === rootId), false)
    const archivedAttention = workbenchQuery(archivedCtx, scoped, { kind: 'attention.list',
      context: { scope: 'archived' }, page: { limit: 50 } })
    assert.equal(archivedAttention.data.some(item => item.rootId === rootId), true)
    const archivedDashboard = workbenchQuery(archivedCtx, scoped, { kind: 'dashboard.summary',
      context: { scope: 'archived' } })
    assert.equal(archivedDashboard.data.attention >= 1, true)

    const currentTasks = workbenchQuery(restoredCtx, scoped, { kind: 'roots.list',
      filter: { history: 'all', scope: 'current' }, page: { limit: 50 } })
    assert.equal(currentTasks.data.some(item => item.rootId === rootId), true)
    const currentAttention = workbenchQuery(restoredCtx, scoped, { kind: 'attention.list',
      context: { scope: 'current' }, page: { limit: 50 } })
    assert.equal(currentAttention.data.some(item => item.rootId === rootId), true)
    assert.equal(workbenchQuery(restoredCtx, scoped, { kind: 'dashboard.summary',
      context: { scope: 'current' } }).data.attention >= 1, true)
  } finally { scoped.close() }
})

function firstPageState() {
  return workbenchQuery({}, store, { kind: 'roots.list', page: { limit: 1 } }).data[0].controlState
}

await test('findings/traffic/assets/logs/attention: text filters are real', () => {
  const findings = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: firstRoot }, filter: { text: 'Listed' } })
  assert.equal(findings.data.length, 1)
  assert.equal(findings.data[0].description, 'd', 'task overview list rows expose how the finding was recorded')
  assert.equal(findings.data[0].impact, 'i', 'task overview list rows expose recorded impact without opening every detail')
  const traffic = workbenchQuery({}, store, { kind: 'traffic.list', context: { rootId: firstRoot }, filter: { text: 'receipt-0' } })
  assert.equal(traffic.data.length, 1)
  const assets = workbenchQuery({}, store, { kind: 'assets.list', context: { rootId: firstRoot }, filter: { text: 'request-0' } })
  assert.ok(assets.data.some(row => row.id === 'request-0'))
  const assetKinds = workbenchQuery({}, store, { kind: 'assets.list', context: { rootId: firstRoot }, filter: { kind: 'request' } })
  assert.ok(assetKinds.data.length > 0)
  assert.ok(assetKinds.data.every(row => row.kind === 'request'))
  const attention = workbenchQuery({}, store, { kind: 'attention.list', filter: { text: 'no-such-attention' } })
  assert.equal(attention.data.length, 0)
  const logs = workbenchQuery({}, store, { kind: 'logs.list', context: { rootId: firstRoot }, filter: { text: 'no-such-log' } })
  assert.equal(logs.data.length, 0)
})

await test('roles.list: exposes versions and instances and supports text search', () => {
  const roles = workbenchQuery({}, store, { kind: 'roles.list', context: { rootId: firstRoot }, filter: { text: 'List role' } })
  assert.equal(roles.data.length, 1)
  assert.ok(roles.data[0].versions.length >= 2)
  assert.ok(Array.isArray(roles.data[0].instances))
})

await test('findings/traffic: more than 500 records remain searchable and countable', () => {
  const large = openStore(':memory:')
  try {
    const rootId = 'large-list-root'
    startTaskPolicy(large, rootId, { mode: 'regular', target: 'https://large.example', budget: { workers: 0 } })
    const insertFinding = large.db.prepare('INSERT INTO findings(session_id,id,mode,evidence_level,title,summary,severity,status,target,evidence_refs,description,poc,impact,evidence,created_at,updated_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    const insertReceipt = large.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)')
    for (let i = 0; i < 600; i += 1) {
      const at = new Date(1700000000000 + i * 1000).toISOString()
      insertFinding.run(rootId, 'Record-' + i, 'pentest', 'partial', 'Record ' + i, '', 'medium', 'pending',
        'https://large.example', '[]', '', '', '', '', at, at, i)
      writeFindingMeta(large, rootId, 'Record-' + i, { sourceKind: 'formal', recordType: 'issue' })
      insertReceipt.run(rootId, 'Receipt-' + i, JSON.stringify({
        request: 'GET https://large.example/' + i + ' HTTP/1.1', status: 200, completedAt: at, outcome: 'response', integrityValid: true,
      }))
    }
    insertFinding.run(rootId, 'audit-other-mode', 'code-audit', 'partial', 'Audit-only record', '', 'low', 'pending',
      'https://large.example', '[]', '', '', '', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 999)
    writeFindingMeta(large, rootId, 'audit-other-mode', { sourceKind: 'formal', recordType: 'issue' })
    const all = workbenchQuery({}, large, { kind: 'findings.list', page: { limit: 100 } })
    assert.equal(all.page.total, 601)
    const oldest = workbenchQuery({}, large, { kind: 'findings.list', filter: { text: 'Record 0' }, page: { limit: 100 } })
    assert.equal(oldest.data.length, 1)
    const traffic = workbenchQuery({}, large, { kind: 'traffic.list', context: { rootId }, page: { limit: 100 } })
    assert.equal(traffic.page.total, 600)
    const oldTraffic = workbenchQuery({}, large, { kind: 'traffic.list', context: { rootId }, filter: { text: 'Receipt-0' }, page: { limit: 100 } })
    assert.equal(oldTraffic.data.length, 1)
    const taskPage = workbenchQuery({}, large, { kind: 'findings.list', context: { rootId }, page: { limit: 50 } })
    assert.equal(taskPage.page.total, 600, 'task findings use the pentest finding set only')
    assert.equal(taskPage.data.length, 50)
    assert.ok(taskPage.page.nextCursor)
    const taskPage2 = workbenchQuery({}, large, { kind: 'findings.list', context: { rootId }, page: { limit: 50, cursor: taskPage.page.nextCursor } })
    assert.equal(taskPage2.data.length, 50)
    assert.notEqual(taskPage2.data[0].findingId, taskPage.data[0].findingId)
    const summaryDetail = workbenchQuery({}, large, { kind: 'roots.detail', context: { rootId, detailMode: 'summary' } })
    assert.equal(summaryDetail.data.findingsOmitted, true)
    assert.equal(summaryDetail.data.findings.length, 0)
    const detail = workbenchQuery({}, large, { kind: 'roots.detail', context: { rootId } })
    assert.equal(detail.data.findings.length, 600, 'task detail must not hide findings behind a 50-row slice')
  } finally { large.db.close() }
})

await test('traffic.list: filtering and paging never decode saved response bodies', () => {
  const large = openStore(':memory:')
  const originalBufferFrom = Buffer.from
  let bodyDecodes = 0
  try {
    const rootId = 'traffic-lazy-body-root'
    startTaskPolicy(large, rootId, { mode: 'regular', target: 'https://lazy.example', budget: { workers: 0 } })
    const body = Buffer.from('R'.repeat(64 * 1024))
    const bodyBase64 = body.toString('base64')
    const request = 'GET https://lazy.example/item HTTP/1.1\r\nHost: lazy.example\r\n\r\n'
    const responseHead = 'HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\r\n'
    const sha256 = value => createHash('sha256').update(value).digest('hex')
    const requestSha256 = sha256(request)
    const responseSha256 = sha256(Buffer.concat([Buffer.from(responseHead), body]))
    const insertReceipt = large.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES (?,?,?)')
    for (let index = 0; index < 1000; index += 1) {
      const at = new Date(1800000000000 + index * 1000).toISOString()
      insertReceipt.run(rootId, 'lazy-receipt-' + index, JSON.stringify({
        request, responseHead,
        responseBodyBase64: bodyBase64,
        requestSha256, responseSha256,
        status: 200, outcome: 'response', capturedBytes: body.length, responseBytes: body.length,
        completedAt: at, source: 'host-http-execution',
        receiptCheckVersion: 1, receiptCheck: 'passed', receiptCheckReason: '',
      }))
    }

    Buffer.from = function (value, encodingOrOffset, length) {
      if (typeof value === 'string' && encodingOrOffset === 'base64') bodyDecodes += 1
      return originalBufferFrom.call(this, value, encodingOrOffset, length)
    }

    bodyDecodes = 0
    const started = performance.now()
    const first = workbenchQuery({}, large, { kind: 'traffic.list', context: { rootId }, page: { limit: 20 } })
    const firstMs = performance.now() - started
    assert.equal(first.page.total, 1000)
    assert.equal(first.data.length, 20)
    assert.equal(bodyDecodes, 0, 'normal page must not decode any response body')

    bodyDecodes = 0
    const zeroHit = workbenchQuery({}, large, {
      kind: 'traffic.list', context: { rootId }, filter: { text: 'no-such-receipt' }, page: { limit: 20 },
    })
    assert.equal(zeroHit.page.total, 0)
    assert.equal(zeroHit.data.length, 0)
    assert.equal(bodyDecodes, 0, 'zero-hit search must not decode any response body')

    bodyDecodes = 0
    const statusFiltered = workbenchQuery({}, large, {
      kind: 'traffic.list', context: { rootId }, filter: { status: '404' }, page: { limit: 20 },
    })
    assert.equal(statusFiltered.page.total, 0)
    assert.equal(bodyDecodes, 0, 'status filter must not decode any response body')

    bodyDecodes = 0
    const checkFiltered = workbenchQuery({}, large, {
      kind: 'traffic.list', context: { rootId }, filter: { receiptCheck: 'passed' }, page: { limit: 20 },
    })
    assert.equal(checkFiltered.page.total, 1000)
    assert.equal(bodyDecodes, 0, 'receipt-check filter must use the stored verified state')

    bodyDecodes = 0
    const secondPage = workbenchQuery({}, large, {
      kind: 'traffic.list', context: { rootId }, page: { limit: 20, cursor: first.page.nextCursor },
    })
    assert.equal(secondPage.page.total, 1000)
    assert.equal(secondPage.data.length, 20)
    assert.notEqual(secondPage.data[0].id, first.data[0].id)
    assert.equal(bodyDecodes, 0, 'next page must not decode any response body')
    console.log('measured first-page query ' + firstMs.toFixed(1) + ' ms')
  } finally {
    Buffer.from = originalBufferFrom
    large.db.close()
  }
})

await test('roots.detail is a pure read and does not upsert control projections', () => {
  const pure = openStore(':memory:')
  try {
    const rootId = 'pure-read-root'
    startTaskPolicy(pure, rootId, { mode: 'regular', target: 'https://read.example', budget: { workers: 0 } })
    const before = pure.db.prepare('SELECT total_changes() AS n').get().n
    const detail = workbenchQuery({}, pure, { kind: 'roots.detail', context: { rootId } })
    const after = pure.db.prepare('SELECT total_changes() AS n').get().n
    assert.equal(detail.data.root.rootId, rootId)
    assert.equal(after, before, 'opening task detail must not write business/root metadata')
  } finally { pure.db.close() }
})

await test('status projection: ordinary end is not an attention item; real confirmation is', () => {
  const status = openStore(':memory:')
  try {
    startTaskPolicy(status, 'ended-root', { mode: 'regular', target: 'https://ended.example', budget: { workers: 0 } })
    updateTaskProgress(status, 'ended-root', { planComplete: true, note: 'normal finish' })
    startTaskPolicy(status, 'blocked-root', { mode: 'regular', target: 'https://blocked.example', budget: { workers: 0 } })
    pauseTaskPolicy(status, 'blocked-root', { code: 'needs-user', reason: '需要确认账号归属', evidence: 'test fixture' }, 'workbench')
    const rows = workbenchQuery({}, status, { kind: 'roots.list', page: { limit: 20 } }).data
    const ended = rows.find(row => row.rootId === 'ended-root')
    const blocked = rows.find(row => row.rootId === 'blocked-root')
    assert.equal(ended.businessState, 'ended')
    assert.equal(ended.attention, null)
    assert.equal(blocked.businessState, 'waiting-user')
    assert.equal(blocked.attention.kind, 'root-blocker')
    const attention = workbenchQuery({}, status, { kind: 'attention.list', page: { limit: 20 } }).data
    assert.equal(attention.some(row => row.rootId === 'ended-root'), false)
    assert.equal(attention.some(row => row.rootId === 'blocked-root' && row.kind === 'root-blocker'), true)
  } finally { status.db.close() }
})

await test('duration: terminal, paused and expired tasks stop growing', () => {
  const startedAt = 1_000_000
  assert.equal(taskElapsed({ startedAt, finishedAt: startedAt + 60_000 }, startedAt + 900_000).elapsedMs, 60_000)
  assert.equal(taskElapsed({ startedAt, pausedAt: startedAt + 30_000 }, startedAt + 900_000).elapsedMs, 30_000)
  assert.equal(taskElapsed({ startedAt, budget: { deadline: startedAt + 45_000 } }, startedAt + 900_000).elapsedMs, 45_000)
  const pausedElapsedMs = taskElapsed({ startedAt, pausedElapsedMs: 20_000, blocker: { recordedAt: startedAt + 80_000 } }, startedAt + 300_000)
  assert.equal(pausedElapsedMs.elapsedMs, 60_000)
})

await test('finding detail keeps its owner id and bounds repeated receipts without losing the total', () => {
  const bounded = openStore(':memory:')
  try {
    const rootId = 'finding-receipt-root'
    startTaskPolicy(bounded, rootId, { mode: 'regular', target: 'https://receipts.example', budget: { workers: 0 } })
    saveTaskContext(bounded, rootId, {
      assets: [{ id: 'site', url: 'https://receipts.example', inScope: true }], checks: [], methods: [],
      requests: [{ id: 'req-shared', revision: 'r1', endpoint: 'https://receipts.example/api', authContext: 'anonymous',
        valid: true, request: 'GET /api HTTP/1.1\r\nHost: receipts.example\r\n\r\n', response: 'HTTP/1.1 200 OK\r\n\r\nok' }],
    })
    bounded.db.prepare('INSERT INTO findings(session_id,id,mode,evidence_level,title,summary,severity,status,target,evidence_refs,description,poc,impact,evidence,created_at,updated_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(rootId, 'F-receipts', 'pentest', 'partial', 'Repeated receipts', 'summary', 'high', 'pending',
        'https://receipts.example', JSON.stringify([{ kind: 'request', id: 'req-shared' }]), '', '', '', '',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)
    const insertReceipt = bounded.db.prepare('INSERT INTO execution_receipts(session_id,id,record) VALUES(?,?,?)')
    for (let index = 0; index < 60; index += 1) {
      insertReceipt.run(rootId, 'receipt-' + index, JSON.stringify({
        requestId: 'req-shared', requestRevision: 'r1', status: 200, completedAt: new Date(1700000000000 + index * 1000).toISOString(),
        outcome: 'response', current: index === 59, integrityValid: true,
      }))
    }
    bounded.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
      .run(rootId, 'file-evidence', '', 'digest', JSON.stringify({ id: 'file-evidence', name: 'evidence.txt', sourceUrl: 'local' }))
    bounded.db.prepare('UPDATE findings SET evidence_refs=? WHERE session_id=? AND id=?')
      .run(JSON.stringify([{ kind: 'request', id: 'req-shared' }, { kind: 'file', id: 'file-evidence' }]), rootId, 'F-receipts')
    const detail = workbenchQuery({}, bounded, { kind: 'findings.detail', context: { rootId, findingId: 'F-receipts' } }).data
    assert.equal(detail.sessionId, rootId)
    assert.equal(detail.receiptTotal, 60)
    assert.equal(detail.receipts.length, 50)
    assert.equal(detail.receipts[0].id, 'receipt-59')
    assert.equal(detail.evidenceReferences[0].location, 'unique-legacy')
    assert.equal(detail.evidenceReferences[0].openRef.type, 'request')
    assert.equal(detail.evidenceReferences[0].receiptCount, 60)
    assert.equal(detail.evidenceReferences[0].reasonCode, 'MULTIPLE_RECEIPTS')
    assert.equal(detail.evidenceReferences[1].location, 'missing')
    assert.equal(detail.evidenceReferences[1].quality, 'invalid')
    const material = workbenchQuery({}, bounded, { kind: 'evidence.material',
      context: { rootId, materialKind: 'file', materialId: 'file-evidence', offset: 0, limit: 8192 } }).data
    assert.equal(material.id, 'file-evidence')
    assert.equal(material.name, 'evidence.txt')
    const summary = workbenchQuery({}, bounded, { kind: 'roots.detail', context: { rootId, detailMode: 'summary' } }).data
    assert.equal(summary.findingsOmitted, true)
    assert.equal(summary.findings.length, 0)
    const full = workbenchQuery({}, bounded, { kind: 'roots.detail', context: { rootId } }).data
    assert.equal(full.findingsOmitted, false)
    assert.equal(full.findings.length, 1)
  } finally { bounded.db.close() }
})

await test('T03: same-count material replacement invalidates the old cursor and keeps one complete result', () => {
  const replace = openStore(':memory:')
  try {
    const rootId = 'same-count-root'
    startTaskPolicy(replace, rootId, { mode: 'regular', target: 'https://same-count.example', budget: { workers: 0 } })
    const insert = replace.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
    for (let index = 0; index < 45; index += 1) insert.run(rootId, 'entry-' + index, '', 'digest-' + index,
      JSON.stringify({ name: 'entry-' + index }))
    const first = workbenchQuery({}, replace, {
      kind: 'assets.list', context: { rootId }, filter: { text: 'entry-' }, page: { limit: 20 },
    })
    assert.equal(first.page.total, 45)
    replace.db.prepare('DELETE FROM business_materials WHERE session_id=? AND id=?').run(rootId, 'entry-44')
    insert.run(rootId, 'entry-new', '', 'digest-new', JSON.stringify({ name: 'entry-new' }))
    const stale = workbenchQuery({}, replace, {
      kind: 'assets.list', context: { rootId }, filter: { text: 'entry-' },
      page: { limit: 20, cursor: first.page.nextCursor },
    })
    assert.equal(stale.stale, true, 'an equal-sized replacement must still invalidate the cursor')
    assert.equal(stale.page.total, 45)
    assert.match(stale.notices.join(' '), /列表有更新/)
    const ids = []
    let cursor = ''
    for (let index = 0; index < 4; index += 1) {
      const page = workbenchQuery({}, replace, {
        kind: 'assets.list', context: { rootId }, filter: { text: 'entry-' }, page: { limit: 20, cursor },
      })
      ids.push(...page.data.map(row => row.id))
      cursor = page.page.nextCursor
      if (!cursor) break
    }
    assert.equal(ids.length, 45)
    assert.equal(new Set(ids).size, 45)
    assert.equal(ids.includes('entry-new'), true)
    assert.equal(ids.includes('entry-44'), false)
    const legacyCursor = Buffer.from(JSON.stringify({ offset: 20 }), 'utf8').toString('base64url')
    const legacy = workbenchQuery({}, replace, {
      kind: 'assets.list', context: { rootId }, filter: { text: 'entry-' }, page: { limit: 20, cursor: legacyCursor },
    })
    assert.equal(legacy.stale, true, 'a cursor without revision/query metadata must be treated as stale')
    assert.equal(legacy.data.length, 20)
  } finally { replace.db.close() }
})

await test('T03: target summary and each tab page the same complete round-bound set', () => {
  const targetStore = openStore(':memory:')
  try {
    const projectKey = 'target-page-project'
    const targetId = 'https://target-page.example'
    for (let index = 0; index < 55; index += 1) {
      const rootId = 'target-page-root-' + index
      const startedAt = 1_800_000_000_000 + index
      startTaskPolicy(targetStore, rootId, {
        mode: 'regular', target: targetId, budget: { workers: 0 },
      }, startedAt)
      ensureRoundScope(targetStore, rootId, {
        startedAt, generation: 1, projectKey, targetId, targetKey: targetId,
        environmentId: 'fixture', label: targetId, state: 'current', source: 'fixture',
      })
      saveTaskContext(targetStore, rootId, {
        assets: [{ id: 'asset-' + index, url: targetId + '/asset/' + index }],
        requests: [], checks: [], methods: [],
      })
      registerFinding(targetStore, rootId, 'pentest', {
        title: 'finding-' + index, target: targetId, status: 'pending',
      })
    }
    const context = { projectKey, targetKey: targetId, targetId, environmentId: 'fixture' }
    targetStore.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const summary = workbenchQuery({}, targetStore, {
      kind: 'directory.target', context: { ...context, tab: 'summary' },
    })
    assert.equal(targetStore.roundAttributionReadStats.fullReads, 0, 'target summary must not decode full object records')
    assert.equal(summary.data.counts.rounds, 55)
    assert.equal(summary.data.counts.assets, 55)
    assert.equal(summary.data.counts.findings, 55)
    assert.equal(Object.prototype.hasOwnProperty.call(summary.data, 'rounds'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(summary.data, 'assets'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(summary.data, 'findings'), false)
    targetStore.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const twentyFindings = workbenchQuery({}, targetStore, {
      kind: 'directory.target', context: { ...context, tab: 'findings' }, page: { limit: 20 },
    })
    assert.equal(twentyFindings.data.length, 20)
    assert.equal(twentyFindings.page.total, 55)
    assert.equal(targetStore.roundAttributionReadStats.fullReads, 20,
      'a 20-row findings page must decode exactly 20 full records')
    for (const tab of ['rounds', 'assets', 'findings']) {
      targetStore.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
      const first = workbenchQuery({}, targetStore, {
        kind: 'directory.target', context: { ...context, tab }, page: { limit: 50 },
      })
      if (tab === 'rounds') assert.equal(targetStore.roundAttributionReadStats.fullReads, 0,
        'rounds tab must not decode other tab object records')
      if (tab === 'findings') assert.equal(targetStore.roundAttributionReadStats.fullReads, 50,
        'findings page must decode only the returned page')
      if (tab === 'assets') assert.equal(targetStore.roundAttributionReadStats.fullReads, 50,
        'assets page must decode only the returned page')
      const second = workbenchQuery({}, targetStore, {
        kind: 'directory.target', context: { ...context, tab }, page: { limit: 50, cursor: first.page.nextCursor },
      })
      assert.equal(first.page.total, 55)
      assert.equal(first.data.length, 50)
      assert.equal(second.data.length, 5)
      const identities = [...first.data, ...second.data].map(row => tab === 'rounds' ? row.roundId
        : tab === 'findings' ? row.roundId + ':' + row.findingId : row.roundId + ':' + row.kind + ':' + row.id)
      assert.equal(new Set(identities).size, 55)
    }
    const firstAssets = workbenchQuery({}, targetStore, {
      kind: 'directory.target', context: { ...context, tab: 'assets' }, page: { limit: 50 },
    })
    const anchorRow = firstAssets.data[25]
    targetStore.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
      .run('target-page-root-0', 'target-page-new-material', '', 'target-page-digest', JSON.stringify({ id: 'target-page-new-material', name: 'new.txt' }))
    const anchored = workbenchQuery({}, targetStore, {
      kind: 'directory.target', context: { ...context, tab: 'assets' },
      page: { limit: 50, cursor: firstAssets.page.nextCursor,
        anchor: { id: anchorRow.id, rootId: anchorRow.rootId, roundId: anchorRow.roundId, kind: anchorRow.kind } },
    })
    assert.equal(anchored.stale, true)
    assert.equal(anchored.data.some(row => row.id === anchorRow.id && row.roundId === anchorRow.roundId
      && row.kind === anchorRow.kind), true, 'the structured anchor returns to the exact selected row')

    saveTaskContext(targetStore, 'target-page-root-0', {
      assets: [{ id: 'asset-0', url: targetId + '/asset/0' }, { id: 'duplicate-asset', url: targetId + '/a' }],
      requests: [], checks: [], methods: [],
    })
    saveTaskContext(targetStore, 'target-page-root-1', {
      assets: [{ id: 'asset-1', url: targetId + '/asset/1' }, { id: 'duplicate-asset', url: targetId + '/b' }],
      requests: [], checks: [], methods: [],
    })
    const duplicatePage = workbenchQuery({}, targetStore, {
      kind: 'directory.target', context: { ...context, tab: 'assets' }, page: { limit: 20 },
    })
    targetStore.db.prepare(`DELETE FROM saker_round_objects WHERE root_id=? AND object_kind='asset'
      AND object_id='duplicate-asset'`).run('target-page-root-0')
    const crossRoundAnchor = workbenchQuery({}, targetStore, {
      kind: 'directory.target', context: { ...context, tab: 'assets' },
      page: { limit: 20, cursor: duplicatePage.page.nextCursor,
        anchor: { id: 'duplicate-asset', rootId: 'target-page-root-0',
          roundId: 'target-page-root-0:1800000000000', kind: 'asset' } },
    })
    assert.equal(crossRoundAnchor.stale, true)
    assert.equal(crossRoundAnchor.notices.some(text => /离开结果集/.test(text)), true)
    assert.equal(crossRoundAnchor.notices.some(text => /已定位到原选中记录/.test(text)), false,
      'a vanished anchor must not claim that the same id in another round was located')
    assert.equal(crossRoundAnchor.data.length, 20)
  } finally { targetStore.db.close() }
})

await test('T03: one round with 60 findings and 61 assets decodes only returned pages', () => {
  const exact = openStore(':memory:')
  try {
    const rootId = 'target-exact-page'
    const targetId = 'https://target-exact-page.example'
    const projectKey = 'target-exact-project'
    const environmentId = 'qa'
    const policy = startTaskPolicy(exact, rootId, {
      mode: 'regular', target: targetId, budget: { workers: 0 },
    })
    ensureRoundScope(exact, rootId, {
      startedAt: Number(policy.startedAt), generation: 1, projectKey, targetId,
      targetKey: targetId, environmentId, label: '同名目标 A', state: 'current', source: 'fixture',
    })
    saveTaskContext(exact, rootId, {
      assets: [{ id: 'exact-asset', url: targetId + '/asset' }], requests: [], checks: [], methods: [],
    })
    for (let index = 0; index < 60; index += 1) {
      registerFinding(exact, rootId, 'pentest', {
        title: 'exact finding ' + index, target: targetId, status: 'pending',
      })
      exact.db.prepare(`INSERT INTO business_materials(session_id,id,source_url,digest,record)
        VALUES(?,?,?,?,?)`).run(rootId, 'exact-material-' + index, 'local:' + index, 'digest-' + index,
        JSON.stringify({ id: 'exact-material-' + index, name: 'material-' + index + '.txt' }))
    }
    const context = { projectKey, targetKey: targetId, targetId, environmentId }
    exact.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const summary = workbenchQuery({}, exact, {
      kind: 'directory.target', context: { ...context, tab: 'summary' },
    })
    assert.deepEqual(summary.data.counts, {
      rounds: 1, currentRounds: 1, archivedRounds: 0, findings: 60, assets: 61,
    })
    assert.equal(exact.roundAttributionReadStats.fullReads, 0)

    exact.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const rounds = workbenchQuery({}, exact, {
      kind: 'directory.target', context: { ...context, tab: 'rounds' }, page: { limit: 20 },
    })
    assert.equal(rounds.data.length, 1)
    assert.equal(exact.roundAttributionReadStats.fullReads, 0)

    exact.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const findingsPage = workbenchQuery({}, exact, {
      kind: 'directory.target', context: { ...context, tab: 'findings' }, page: { limit: 20 },
    })
    assert.equal(findingsPage.page.total, 60)
    assert.equal(findingsPage.data.length, 20)
    assert.equal(exact.roundAttributionReadStats.fullReads, 20)
    const findingCursor = JSON.parse(Buffer.from(findingsPage.page.nextCursor, 'base64url').toString('utf8'))
    assert.equal(findingCursor.anchor.id, findingsPage.data.at(-1).findingId,
      'a finding cursor must anchor by findingId, not by the root or round id')

    const sameContextFirst = workbenchQuery({}, exact, {
      kind: 'directory.target', context: { ...context, tab: 'assets' }, page: { limit: 20 },
    })
    const assetUpdatedBefore = exact.db.prepare(`SELECT updated_at FROM saker_round_objects
      WHERE root_id=? AND started_at=? AND object_kind='asset' AND object_id='exact-asset'`)
      .get(rootId, Number(policy.startedAt)).updated_at
    saveTaskContext(exact, rootId, {
      assets: [{ id: 'exact-asset', url: targetId + '/asset' }], requests: [], checks: [], methods: [],
    })
    const assetUpdatedAfter = exact.db.prepare(`SELECT updated_at FROM saker_round_objects
      WHERE root_id=? AND started_at=? AND object_kind='asset' AND object_id='exact-asset'`)
      .get(rootId, Number(policy.startedAt)).updated_at
    assert.equal(assetUpdatedAfter, assetUpdatedBefore,
      'saving identical task context must not rewrite the mapped object timestamp')
    const sameContextSecond = workbenchQuery({}, exact, {
      kind: 'directory.target', context: { ...context, tab: 'assets' },
      page: { limit: 20, cursor: sameContextFirst.page.nextCursor },
    })
    assert.equal(sameContextSecond.stale, false,
      'an unchanged save must not invalidate the existing cursor')
    assert.equal(sameContextSecond.data.length, 20)
    assert.equal(sameContextSecond.data.some(row =>
      sameContextFirst.data.some(first => first.roundId === row.roundId && first.kind === row.kind
        && first.id === row.id && first.objectVersion === row.objectVersion)), false)

    let cursor = null
    const assetIds = []
    const pageSizes = []
    for (let pageIndex = 0; pageIndex < 4; pageIndex += 1) {
      exact.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
      const page = workbenchQuery({}, exact, {
        kind: 'directory.target', context: { ...context, tab: 'assets' },
        page: { limit: 20, ...(cursor ? { cursor } : {}) },
      })
      assert.equal(page.page.total, 61)
      assert.equal(exact.roundAttributionReadStats.fullReads, page.data.length)
      pageSizes.push(page.data.length)
      assetIds.push(...page.data.map(row => row.kind + ':' + row.id))
      cursor = page.page.nextCursor
    }
    assert.deepEqual(pageSizes, [20, 20, 20, 1])
    assert.equal(cursor, null)
    assert.equal(new Set(assetIds).size, 61)
  } finally { exact.db.close() }
})

await test('T03: 150 targets, 1,000 rounds, 530 materials and 900 findings keep shared counts', () => {
  const scale = openStore(':memory:')
  try {
    const targetUrl = index => 'https://scale-' + index + '.example'
    const projectKey = 'scale-project'
    for (let index = 0; index < 1_000; index += 1) {
      const rootId = 'scale-root-' + String(index).padStart(4, '0')
      const targetIndex = index % 150
      const targetId = targetUrl(targetIndex)
      const startedAt = 1_900_000_000_000 + index
      startTaskPolicy(scale, rootId, {
        mode: 'regular', target: targetId, budget: { workers: 0 },
      }, startedAt)
      ensureRoundScope(scale, rootId, {
        startedAt, generation: 1, projectKey, targetId, targetKey: targetId,
        environmentId: 'prod', label: 'scale target ' + targetIndex, state: 'current', source: 'fixture',
      })
      saveTaskContext(scale, rootId, {
        assets: [{ id: 'scale-asset-' + index, url: targetId + '/asset/' + index }],
        requests: [], checks: [], methods: [],
      })
      if (index < 900) registerFinding(scale, rootId, 'pentest', {
        title: 'scale finding ' + index, target: targetId, status: 'pending',
      })
      if (index === 0) {
        for (let material = 0; material < 530; material += 1) {
          scale.db.prepare(`INSERT INTO business_materials(session_id,id,source_url,digest,record)
            VALUES(?,?,?,?,?)`).run(rootId, 'scale-material-' + material, 'local:' + material,
            'scale-digest-' + material, JSON.stringify({ id: 'scale-material-' + material,
              name: 'scale-material-' + material + '.txt' }))
        }
      }
    }
    const roots = workbenchQuery({}, scale, {
      kind: 'roots.list', filter: { history: 'all' }, page: { limit: 100 },
    })
    assert.equal(roots.page.total, 1_000)
    assert.equal(roots.data.length, 100)
    const context = { projectKey, targetKey: targetUrl(0), targetId: targetUrl(0), environmentId: 'prod' }
    scale.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const summary = workbenchQuery({}, scale, {
      kind: 'directory.target', context: { ...context, tab: 'summary' },
    })
    assert.deepEqual(summary.data.counts, {
      rounds: 7, currentRounds: 7, archivedRounds: 0, findings: 6, assets: 537,
    })
    assert.equal(scale.roundAttributionReadStats.fullReads, 0)
    scale.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const rounds = workbenchQuery({}, scale, {
      kind: 'directory.target', context: { ...context, tab: 'rounds' }, page: { limit: 20 },
    })
    assert.equal(rounds.page.total, 7)
    assert.equal(scale.roundAttributionReadStats.fullReads, 0)
    scale.roundAttributionReadStats = { fullReads: 0, metadataReads: 0 }
    const assets = workbenchQuery({}, scale, {
      kind: 'directory.target', context: { ...context, tab: 'assets' }, page: { limit: 20 },
    })
    assert.equal(assets.page.total, 537)
    assert.equal(assets.data.length, 20)
    assert.equal(scale.roundAttributionReadStats.fullReads, 20)
  } finally { scale.db.close() }
})

await test('P10: explicit asset key opens its page and a missing key never falls back to the first asset', () => {
  const rootId = 'asset-map-focus'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://asset-focus.example', budget: { workers: 0 } })
  saveTaskContext(store, rootId, {
    assets: Array.from({ length: 42 }, (_, index) => ({ id: 'focus-asset-' + String(index).padStart(2, '0'),
      url: 'https://asset-focus-' + String(index).padStart(2, '0') + '.example/app', inScope: true, reachable: true })),
    requests: [], checks: [], methods: [],
  })
  const first = workbenchQuery({}, store, { kind: 'assets.map', context: { rootId }, page: { limit: 20 } })
  const second = workbenchQuery({}, store, { kind: 'assets.map', context: { rootId },
    page: { limit: 20, cursor: first.page.nextCursor } })
  const target = second.data.assets[15]
  assert.ok(target)
  const located = workbenchQuery({}, store, { kind: 'assets.map', context: { rootId, assetKey: target.id }, page: { limit: 20 } })
  assert.equal(located.data.selected?.id, target.id)
  assert.equal(located.data.assets.some(row => row.id === target.id), true)
  const missing = workbenchQuery({}, store, { kind: 'assets.map',
    context: { rootId, assetKey: 'asset:not-present' }, page: { limit: 20 } })
  assert.equal(missing.data.selected, null)
  assert.equal(missing.data.assets.some(row => row.id === 'asset:not-present'), false)
  assert.equal(missing.notices.some(text => /指定.*不在/.test(text)), true)
})

await test('P4: a missing or ambiguous request version never falls back to another round version', () => {
  const rootId = 'request-version-exact'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://request-version.example', budget: { workers: 0 } })
  saveTaskContext(store, rootId, {
    assets: [{ id: 'site', url: 'https://request-version.example', inScope: true }], checks: [], methods: [],
    requests: [
      { id: 'req-version', revision: 'r1', endpoint: 'https://request-version.example/api', authContext: 'a',
        valid: true, request: 'GET /api HTTP/1.1\r\nHost: request-version.example\r\n\r\n', response: 'HTTP/1.1 200 OK\r\n\r\nr1' },
      { id: 'req-version', revision: 'r2', endpoint: 'https://request-version.example/api?r=2', authContext: 'a',
        valid: true, request: 'GET /api?r=2 HTTP/1.1\r\nHost: request-version.example\r\n\r\n', response: 'HTTP/1.1 200 OK\r\n\r\nr2' },
    ],
  })
  const startedAt = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId).record).startedAt
  const roundId = rootId + ':' + startedAt
  const exact = workbenchQuery({}, store, { kind: 'evidence.material',
    context: { rootId, roundId, materialKind: 'request', materialId: 'req-version:r1', offset: 0, limit: 8192 } })
  assert.equal(exact.data.revision, 'r1')
  assert.throws(() => workbenchQuery({}, store, { kind: 'evidence.material',
    context: { rootId, roundId, materialKind: 'request', materialId: 'req-version:r99', offset: 0, limit: 8192 } }),
  /版本不存在或不属于/)
  assert.throws(() => workbenchQuery({}, store, { kind: 'evidence.material',
    context: { rootId, roundId, materialKind: 'request', materialId: 'req-version', offset: 0, limit: 8192 } }),
  /多个请求版本/)
})

console.log(failed ? `\n${failed} failed` : '\nall workbench list filter tests passed')
store.db.close()
process.exit(failed ? 1 : 0)
