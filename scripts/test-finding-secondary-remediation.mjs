import assert from 'node:assert/strict'
import { openStore, getFinding, registerFinding, updateFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy, updateTaskProgress, archiveTaskRound } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'
import { workbenchQuery, workbenchCommand } from '../plugins/dsh-redteam-results/lib/workbench.js'
import {
  saveFindingName, saveFindingFormalReview, writeFindingAccess, readFindingPresentationMeta,
} from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { findingsSummary } from '../plugins/dsh-redteam-results/lib/finding-presentation.js'
import { previewFindingReconciliation } from '../plugins/dsh-redteam-results/lib/finding-reconciliation.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

function fixture({ includeExtra = false } = {}) {
  const store = openStore(':memory:')
  const rootId = 'secondary-root'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://secondary.example', budget: { workers: 0 } })
  const ids = {}
  for (const key of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']) {
    const row = registerFinding(store, rootId, 'pentest', {
      title: `${key} 原始问题`, severity: key === 'D' ? 'medium' : key === 'A' ? 'low' : 'high',
      target: 'https://secondary.example', description: `${key} 原始依据`,
    })
    ids[key] = row.id
  }
  const full = { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' }
  for (const key of ['C', 'D', 'E', 'F', 'G', 'H']) {
    const finding = getFinding(store, rootId, ids[key])
    saveFindingName(store, { rootId, findingId: ids[key], requestId: `secondary-name-${key}-0001`,
      expectedFindingRevision: finding.updatedAt, name: full })
  }
  const review = (key, data) => {
    const finding = getFinding(store, rootId, ids[key])
    return saveFindingFormalReview(store, {
      rootId, findingId: ids[key], requestId: `secondary-review-${key}-0001`,
      expectedFindingRevision: finding.updatedAt, ratingSystem: '校规甲', ruleVersion: '1',
      basisNote: '人工复核依据', ...data,
    }, 'fixture-user')
  }
  review('C', { decision: 'confirmed', issueConfirmed: true, formalSeverity: '', ratingSystem: '', ruleVersion: '' })
  review('D', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium' })
  review('E', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high' })
  review('F', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high' })
  updateFinding(store, rootId, 'pentest', ids.F, { description: 'F 的关键依据已在复核后改变' })
  review('G', { decision: 'confirmed', issueConfirmed: false, formalSeverity: '', ratingSystem: '', ruleVersion: '', disposition: 'excluded' })
  review('H', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'low', disposition: 'fixed' })
  if (includeExtra) {
    const info = registerFinding(store, rootId, 'pentest', {
      title: '正式信息', severity: '', target: 'https://secondary.example', sourceKind: 'formal', recordType: 'info',
    })
    ids.INFO = info.id
    const sample = registerFinding(store, rootId, 'pentest', {
      title: '样例高危', severity: 'high', target: 'https://secondary.example', sourceKind: 'sample',
    })
    ids.SAMPLE = sample.id
    const unverified = registerFinding(store, rootId, 'pentest', {
      title: '来源待核', severity: 'high', target: 'https://secondary.example', sourceKind: 'unverified',
    })
    ids.UNVERIFIED = unverified.id
  }
  return { store, rootId, ids }
}

async function query(store, rootId, endpoint, payload = {}) {
  return dispatch({}, store, endpoint, {
    sessionId: rootId, scope: 'session', mode: 'pentest', page: 1, pageSize: 50,
    ...(endpoint === 'findings.list' ? { presentation: true } : {}), ...payload,
  })
}

await test('R1 formal issue statistics never use the row total', async () => {
  const f = fixture({ includeExtra: true })
  const result = await query(f.store, f.rootId, 'findings.list', { source: 'all', recordType: 'all' })
  assert.equal(result.list.total, 11)
  assert.equal(result.summary.formalIssues, 8)
  assert.equal(result.stats.formalIssues, 8)
  assert.equal(result.stats.issues, result.summary.issues)
  const grouped = await query(f.store, f.rootId, 'findings.groups', { source: 'all', recordType: 'all' })
  assert.equal(grouped.stats.formalIssues, 8)
  assert.equal(grouped.summary.formalIssues, 8)
  const infoOnly = await query(f.store, f.rootId, 'findings.list', { source: 'all', recordType: 'info' })
  assert.equal(infoOnly.stats.formalIssues, 0)
  assert.equal(infoOnly.list.total, 1)
})

await test('R1b summary deduplicates identical versions at the aggregation boundary', async () => {
  const f = fixture()
  const rows = (await query(f.store, f.rootId, 'findings.list')).list.rows
  const e = rows.find(row => row.findingId === f.ids.E)
  const summary = findingsSummary([...rows, e, e], { source: 'all', recordType: 'all' })
  assert.equal(summary.total, 8)
  assert.equal(summary.formalIssues, 8)
  assert.equal(summary.grades.high, 1)
  assert.equal(summary.grades.medium, 1)
})

await test('R2 typo checkbox cannot exempt system or issue-type replacement', async () => {
  for (const [field, value] of [['system', '财务系统'], ['issueType', '归档错误']]) {
    const f = fixture()
    const current = getFinding(f.store, f.rootId, f.ids.E)
    const before = readFindingPresentationMeta(f.store, f.rootId, f.ids.E).nameHistory.length
    const name = { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞', [field]: value }
    assert.throws(() => saveFindingName(f.store, {
      rootId: f.rootId, findingId: f.ids.E, requestId: `secondary-typo-${field}-0001`,
      expectedFindingRevision: current.updatedAt, nonSubstantive: true, name,
    }), error => error.code === 'SUBSTANTIVE_CHANGE_REQUIRED')
    assert.equal(readFindingPresentationMeta(f.store, f.rootId, f.ids.E).nameHistory.length, before)
    assert.equal((await query(f.store, f.rootId, 'findings.list', { severity: 'high' })).list.total, 1)
  }
})

await test('R3 missing archive cutoff cannot borrow a later name or decision', async () => {
  const store = openStore(':memory:')
  const rootId = 'cutoff-missing-root'
  const startedAt = 1700000000000
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://cutoff.example', budget: { workers: 0 } }, startedAt)
  const finding = registerFinding(store, rootId, 'pentest', {
    title: '旧题', severity: 'high', target: 'https://cutoff.example', description: '旧依据',
  })
  const roundId = rootId + ':' + startedAt
  saveFindingName(store, { rootId, findingId: finding.id, roundId, requestId: 'secondary-cutoff-old-name-0001',
    expectedFindingRevision: finding.updatedAt,
    name: { entity: '二〇二四学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  saveFindingFormalReview(store, { rootId, findingId: finding.id, roundId, requestId: 'secondary-cutoff-old-review-0001',
    expectedFindingRevision: finding.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '旧依据' }, 'fixture-user')
  store.db.prepare('UPDATE saker_finding_names SET created_at=? WHERE session_id=? AND finding_id=?')
    .run('2024-03-01T00:00:00.000Z', rootId, finding.id)
  store.db.prepare('UPDATE saker_finding_formal_reviews SET created_at=? WHERE session_id=? AND finding_id=?')
    .run('2024-03-01T00:00:00.000Z', rootId, finding.id)
  saveFindingName(store, { rootId, findingId: finding.id, roundId, requestId: 'secondary-cutoff-late-name-0001',
    expectedFindingRevision: finding.updatedAt,
    name: { entity: '二〇二六学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  store.db.prepare('UPDATE saker_finding_names SET created_at=? WHERE session_id=? AND finding_id=? AND request_id=?')
    .run('2026-03-01T00:00:00.000Z', rootId, finding.id, 'secondary-cutoff-late-name-0001')
  updateTaskProgress(store, rootId, { cancelled: true })
  archiveTaskRound(store, rootId, 'desktop-user', 1735689600000)
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://cutoff.example', budget: { workers: 0 } }, 1735689700000)
  const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?').get(rootId, startedAt)
  const record = JSON.parse(archived.record)
  delete record.endedAt
  store.db.prepare('UPDATE task_rounds SET record=? WHERE session_id=? AND started_at=?')
    .run(JSON.stringify(record), rootId, startedAt)
  const detail = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId, roundId, findingId: finding.id } }).data
  assert(!detail.presentation.displayTitle.includes('二〇二六学院'))
  assert.equal(detail.reviewState, 'review')
  assert.equal(detail.presentation.reasonCode, 'historical-cutoff-missing')
  const listed = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId, roundId }, filter: {}, page: { limit: 50 } })
  assert(listed.data.every(row => !row.presentation.displayTitle.includes('二〇二六学院')))
  assert.equal(listed.summary.states.confirmed, 0)
})

await test('R4 rating system and rule version apply identically to results and groups', async () => {
  const f = fixture()
  const current = getFinding(f.store, f.rootId, f.ids.E)
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: f.ids.E, requestId: 'secondary-rule-v2-0001',
    expectedFindingRevision: current.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '2', basisNote: '第二版制度' }, 'fixture-user')
  for (const endpoint of ['findings.list', 'findings.groups']) {
    const v1 = await query(f.store, f.rootId, endpoint, { reviewState: 'confirmed', ratingSystem: '校规甲', ruleVersion: '1' })
    const v2 = await query(f.store, f.rootId, endpoint, { reviewState: 'confirmed', ratingSystem: '校规甲', ruleVersion: '2' })
    const rowIds = response => (response.list ? response.list.rows : response.groups.flatMap(group => group.items)).map(row => row.findingId)
    assert.deepEqual(rowIds(v1), [f.ids.D])
    assert.deepEqual(rowIds(v2), [f.ids.E])
  }
})

await test('R5 unknown review survives a severity filter and prevents an exact zero', async () => {
  const f = fixture()
  const original = f.store.db.prepare.bind(f.store.db)
  f.store.db.prepare = sql => {
    const statement = original(sql)
    if (!String(sql).includes('saker_finding_formal_reviews')) return statement
    return new Proxy(statement, { get(target, property, receiver) {
      if (property === 'all') return (...args) => {
        if (args.includes(f.ids.E)) throw new Error('simulated E timeout')
        return target.all(...args)
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }
  try {
    const high = await query(f.store, f.rootId, 'findings.list', { severity: 'high' })
    assert.equal(high.completeness.gradeComplete, false)
    assert.equal(high.stats.gradeComplete, false)
    assert.equal(high.stats.grades, null)
    assert.equal(high.completeness.reviewReadFailed > 0, true)
  } finally { f.store.db.prepare = original }
  const restored = await query(f.store, f.rootId, 'findings.list', { severity: 'high' })
  assert.equal(restored.completeness.gradeComplete, true)
  assert.deepEqual(restored.list.rows.map(row => row.findingId), [f.ids.E])
})

await test('R6 missing-reference card counts only missing references', async () => {
  const f = fixture()
  registerFinding(f.store, f.rootId, 'pentest', { title: '缺引用', severity: 'high',
    target: 'https://secondary.example', evidenceRefs: [{ kind: 'asset', id: 'absent-asset' }] })
  const dashboard = workbenchQuery({}, f.store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } }).data
  assert.equal(dashboard.missingReferences, 1)
  const filtered = await query(f.store, f.rootId, 'findings.list', { evidence: 'missing' })
  assert.equal(filtered.list.total, 1)
})

await test('R7 query revision changes with rule version and is stable when unchanged', async () => {
  const f = fixture()
  const first = await query(f.store, f.rootId, 'findings.list')
  const repeated = await query(f.store, f.rootId, 'findings.list')
  assert.equal(first.query.revision, repeated.query.revision)
  const current = getFinding(f.store, f.rootId, f.ids.E)
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: f.ids.E, requestId: 'secondary-revision-v2-0001',
    expectedFindingRevision: current.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '2', basisNote: '制度换版' }, 'fixture-user')
  const changed = await query(f.store, f.rootId, 'findings.list')
  assert.notEqual(changed.query.revision, first.query.revision)
  const stable = await query(f.store, f.rootId, 'findings.list')
  assert.equal(stable.query.revision, changed.query.revision)
})

await test('R8 each presentation carries a content revision independent of database row time', async () => {
  const f = fixture()
  const first = await query(f.store, f.rootId, 'findings.list')
  const before = first.list.rows.find(row => row.findingId === f.ids.E).presentationRevision
  assert.match(before, /^[a-f0-9]{64}$/)
  const current = getFinding(f.store, f.rootId, f.ids.E)
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: f.ids.E, requestId: 'secondary-row-revision-0001',
    expectedFindingRevision: current.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '2', basisNote: '版本变化' }, 'fixture-user')
  const second = await query(f.store, f.rootId, 'findings.list')
  const afterRow = second.list.rows.find(row => row.findingId === f.ids.E)
  const after = afterRow.presentationRevision
  assert.notEqual(before, after)
  const detail = workbenchQuery({}, f.store, { kind: 'findings.detail',
    context: { rootId: f.rootId, findingId: f.ids.E, roundId: afterRow.roundId || '' } }).data
  assert.equal(detail.presentationRevision, after)
})

await test('B08 viewing stays available while edit permission is revoked for name, note and review', async () => {
  const f = fixture()
  writeFindingAccess(f.store, f.rootId, f.ids.E, { visible: true, authorized: true, canEdit: false })
  const detail = workbenchQuery({}, f.store, { kind: 'findings.detail',
    context: { rootId: f.rootId, findingId: f.ids.E } }).data
  assert.equal(detail.presentation.editable, false)
  assert.equal(detail.displayTitle.includes('信息泄露'), true)
  const before = readFindingPresentationMeta(f.store, f.rootId, f.ids.E)
  const commands = [
    { kind: 'finding.name.save', commandId: 'secondary-readonly-name-0001', context: { rootId: f.rootId },
      payload: { findingId: f.ids.E, requestId: 'secondary-readonly-name-0002',
        expectedFindingRevision: before.findingRevision,
        name: { entity: '只读不应保存', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } } },
    { kind: 'finding.note.save', commandId: 'secondary-readonly-note-0001',
      context: { rootId: f.rootId, roundId: before.formalLatest?.roundId || detail.attribution?.roundId || '' },
      payload: { findingId: f.ids.E, note: '只读不应写入', expectedRevision: 0 } },
    { kind: 'finding.formal-review.save', commandId: 'secondary-readonly-review-0001', context: { rootId: f.rootId },
      payload: { findingId: f.ids.E, requestId: 'secondary-readonly-review-0002',
        expectedFindingRevision: before.findingRevision, decision: 'confirmed', issueConfirmed: true,
        formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '2', basisNote: '只读不应保存' } },
  ]
  for (const command of commands) {
    if (command.kind === 'finding.note.save' && !command.context.roundId) {
      const policy = f.store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(f.rootId)
      command.context.roundId = f.rootId + ':' + JSON.parse(policy.record).startedAt
    }
    await assert.rejects(() => workbenchCommand({}, f.store, command),
      error => ['READ_ONLY', 'round-not-found', 'MISSING_PREREQUISITE'].includes(error.code) || /只读/.test(error.message))
  }
  const afterDenied = readFindingPresentationMeta(f.store, f.rootId, f.ids.E)
  assert.equal(afterDenied.nameHistory.length, before.nameHistory.length)
  assert.equal(afterDenied.formalHistory.length, before.formalHistory.length)
  assert.equal(afterDenied.nameLatest.name.entity, '星河学院')
  writeFindingAccess(f.store, f.rootId, f.ids.E, { visible: true, authorized: true, canEdit: true })
  const restored = workbenchQuery({}, f.store, { kind: 'findings.detail',
    context: { rootId: f.rootId, findingId: f.ids.E } }).data
  assert.equal(restored.presentation.editable, true)
  const current = getFinding(f.store, f.rootId, f.ids.E)
  const saved = saveFindingName(f.store, { rootId: f.rootId, findingId: f.ids.E,
    requestId: 'secondary-edit-restored-name-0001', expectedFindingRevision: current.updatedAt,
    name: { entity: '复核学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } })
  assert.equal(saved.ok, true)
})

await test('B12 reconciliation preview is repeatable, read-only and keeps original high/medium buckets exclusive', async () => {
  const f = fixture({ includeExtra: true })
  writeFindingAccess(f.store, f.rootId, f.ids.A, { visible: false, authorized: false })
  const first = previewFindingReconciliation(f.store, { rootId: f.rootId })
  const second = previewFindingReconciliation(f.store, { rootId: f.rootId })
  assert.deepEqual(first, second)
  assert.equal(first.writes, 0)
  assert.equal(first.rawRows, 11)
  assert.equal(first.sources.formal, 9)
  assert.equal(first.sources.sample, 1)
  assert.equal(first.sources.unverified, 1)
  assert.equal(Object.values(first.originalRatings.high).reduce((a, b) => a + b, 0), first.totals.high)
  assert.equal(Object.values(first.originalRatings.medium).reduce((a, b) => a + b, 0), first.totals.medium)
  assert.equal(first.originalSeverity.high + first.originalSeverity.medium, 9)
  assert.equal(first.totals.high + first.totals.medium, 7,
    'formal reconciliation buckets must exclude sample, unverified and non-issue rows')
  assert.equal(first.originalRatings.high['confirmed-high'], 1)
  assert.equal(first.originalRatings.medium['confirmed-medium'], 1)
})

console.log(failed ? `\n${failed} secondary finding remediation checks failed` : '\nsecondary finding remediation checks passed')
process.exitCode = failed ? 1 : 0
