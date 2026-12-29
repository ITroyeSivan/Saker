import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { openStore, getFinding, registerFinding, updateFinding, modeCounts, ledgerOverview } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy, archiveTaskRound, updateTaskProgress } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { workbenchQuery, workbenchCommand } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'
import {
  saveFindingName, saveFindingFormalReview, writeFindingAccess,
  readFindingPresentationMeta, readFindingFormalReviews,
} from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { saveFindingNote } from '../plugins/dsh-redteam-results/lib/finding-notes.js'
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js'
import {
  formatFindingTitle, toFindingPresentation, findingsSummary, dedupeFindingPresentations, parseCvssV4Score,
} from '../plugins/dsh-redteam-results/lib/finding-presentation.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}
const FORMAL = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']

function fixture({ sampleHigh = false, includeK = false, includeInfo = false, eEvidenceRefs = [] } = {}) {
  const store = openStore(':memory:')
  const rootId = 'p0-root'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const ids = {}
  const add = (key, input = {}) => {
    const f = registerFinding(store, rootId, 'pentest', {
      title: key === 'B' ? '示例学院' : `${key} 原题`, severity: key === 'J' ? '' : 'high',
      target: 'https://fixture.example', description: `${key} 原始事实`, ...input,
    })
    ids[key] = f.id
    return f
  }
  for (const key of FORMAL) add(key, {
    severity: key === 'B' ? 'medium' : key === 'H' ? 'low' : 'high',
    ...(key === 'E' && eEvidenceRefs.length ? { evidenceRefs: eEvidenceRefs } : {}),
  })
  add('I', { severity: 'high', sourceKind: 'sample' })
  add('J', { severity: '', sourceKind: 'unverified' })
  if (includeInfo) add('INFO', { title: '公告信息', severity: '', recordType: 'info' })
  if (includeK) {
    add('K', { title: 'K-SECRET-TITLE-UNIQUE', summary: 'K-SECRET-SUMMARY-UNIQUE' })
    writeFindingAccess(store, rootId, ids.K, { visible: false, authorized: false })
  }
  const full = { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' }
  for (const key of ['C', 'D', 'E', 'F', 'G', 'H']) {
    saveFindingName(store, { rootId, findingId: ids[key], requestId: `p0-name-${key}-0001`,
      expectedFindingRevision: getFinding(store, rootId, ids[key]).updatedAt, name: full })
  }
  const review = (key, data) => {
    const finding = getFinding(store, rootId, ids[key])
    return saveFindingFormalReview(store, {
      rootId, findingId: ids[key], requestId: `p0-review-${key}-0001`,
      expectedFindingRevision: finding.updatedAt, ratingSystem: '校规甲', ruleVersion: '1',
      basisNote: '人工复核依据', ...data,
    }, 'fixture-user')
  }
  review('C', { decision: 'confirmed', issueConfirmed: true, formalSeverity: '', ratingSystem: '', ruleVersion: '' })
  review('D', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium' })
  review('E', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high' })
  review('F', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high' })
  updateFinding(store, rootId, 'pentest', ids.F, { description: 'F 关键依据已在复核后变化' })
  review('G', { decision: 'confirmed', issueConfirmed: false, formalSeverity: '', ratingSystem: '', ruleVersion: '', disposition: 'excluded' })
  review('H', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'low', disposition: 'fixed' })
  if (sampleHigh) {
    saveFindingName(store, { rootId, findingId: ids.I, requestId: 'p0-name-I-0001',
      expectedFindingRevision: getFinding(store, rootId, ids.I).updatedAt, name: { ...full, entity: '样例学院' } })
    saveFindingFormalReview(store, { rootId, findingId: ids.I, requestId: 'p0-review-I-0001',
      expectedFindingRevision: getFinding(store, rootId, ids.I).updatedAt,
      decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲',
      ruleVersion: '1', basisNote: '样例人工结论' }, 'fixture-user')
  }
  return { store, rootId, ids }
}

function list(store, rootId, filter = {}, page = { limit: 50 }, contextExtra = {}) {
  return workbenchQuery({}, store, { kind: 'findings.list', context: { rootId, ...contextExtra }, filter, page })
}
async function results(store, rootId, extra = {}) {
  return dispatch({}, store, 'findings.list', { sessionId: rootId, scope: 'session', mode: 'pentest', presentation: true,
    page: 1, pageSize: 50, ...extra })
}
async function groups(store, rootId, extra = {}) {
  return dispatch({}, store, 'findings.groups', { sessionId: rootId, scope: 'session', mode: 'pentest', ...extra })
}
function roundOf(store, rootId) {
  const row = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId)
  return rootId + ':' + JSON.parse(row.record).startedAt
}

await test('01-1/01-2 workbench, results, groups and dashboard share one formal A-H collection', async () => {
  const f = fixture()
  const page = list(f.store, f.rootId)
  assert.equal(page.page.total, 8)
  assert.deepEqual(page.summary.states, { review: 3, 'needs-grade': 1, confirmed: 2, excluded: 1, fixed: 1, unknown: 0, info: 0 })
  assert.equal(page.summary.grades.high, 1)
  assert.equal(page.summary.grades.medium, 1)
  const result = await results(f.store, f.rootId)
  assert.equal(result.list.total, 8)
  assert(result.list.rows.every(row => Number.isInteger(row.seq) && row.seq > 0), 'results/presentation rows keep the numeric finding sequence')
  assert.deepEqual(result.list.rows.map(row => row.reviewState).sort(), page.data.map(row => row.reviewState).sort())
  assert.equal(result.stats.grades.high, 1)
  assert.equal(result.completeness.sourceComplete, true)
  const grouped = await groups(f.store, f.rootId)
  assert.equal(grouped.groups.reduce((sum, group) => sum + group.count, 0), 8)
  assert.equal(grouped.stats.grades.high, 1)
  const dashboard = workbenchQuery({}, f.store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
  assert.equal(dashboard.data.reviewSummary.total, 8)
  assert.equal(dashboard.data.findingSeverities.total, 2)
  assert.equal(dashboard.data.findingSeverities.groups.find(group => group.severity === 'high').total, 1)
  const high = list(f.store, f.rootId, { severity: 'high' })
  assert.deepEqual(high.data.map(row => row.findingId), [f.ids.E])
  assert.equal(high.page.total, 1)
  assert.equal(high.summary.grades.high, 1)
  const highResult = await results(f.store, f.rootId, { severity: 'high' })
  assert.equal(highResult.list.total, 1)
  assert.equal(highResult.list.rows[0].findingId, f.ids.E)
  assert.equal(highResult.stats.total, 1)
  assert.equal(highResult.stats.grades.high, 1)
  assert.equal((await groups(f.store, f.rootId, { severity: 'high' })).groups.flatMap(group => group.items).length, 1)
})

await test('01-1 formal information record is excluded from issue default and counted separately', async () => {
  const f = fixture({ includeInfo: true })
  assert.equal(list(f.store, f.rootId).page.total, 8)
  const allTypes = list(f.store, f.rootId, { recordType: 'all' })
  assert.equal(allTypes.page.total, 9)
  assert.equal(allTypes.summary.issues, 8)
  assert.equal(allTypes.summary.info, 1)
  const result = await results(f.store, f.rootId, { recordType: 'all' })
  assert.equal(result.list.total, 9)
  assert.equal(result.summary.issues, 8)
  assert.equal(result.summary.info, 1)
})

await test('01-3 duplicate versions stay deduped, cross-session identities stay separate, time is [from,to)', async () => {
  const f = fixture()
  const page = list(f.store, f.rootId)
  const deduped = dedupeFindingPresentations([...page.data, page.data[0], page.data[0]])
  assert.equal(deduped.length, 8)
  assert.equal(findingsSummary(deduped, { source: 'formal', recordType: 'issue' }).grades.high, 1)
  startTaskPolicy(f.store, 'second-root', { mode: 'regular', target: 'https://other.example', budget: { workers: 0 } })
  const other = registerFinding(f.store, 'second-root', 'pentest', { title: '另一会话', severity: 'high', target: 'https://other.example' })
  assert.equal(other.id, 'pentest-1')
  saveFindingName(f.store, { rootId: 'second-root', findingId: other.id, requestId: 'p0-other-name-0001',
    expectedFindingRevision: other.updatedAt, name: { entity: '第二学院', system: '门户', location: '首页', issueType: '信息泄露漏洞' } })
  saveFindingFormalReview(f.store, { rootId: 'second-root', findingId: other.id, requestId: 'p0-other-review-0001',
    expectedFindingRevision: other.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '第二会话依据' }, 'fixture-user')
  const global = workbenchQuery({}, f.store, { kind: 'findings.list', filter: {}, page: { limit: 50 } })
  assert.equal(global.page.total, 9)
  assert.equal(global.summary.grades.high, 2)
  assert.equal(list(f.store, f.rootId).page.total, 8)
  const t = '2026-06-01T00:00:00.000Z'
  f.store.db.prepare('UPDATE findings SET created_at=? WHERE session_id=?').run(t, f.rootId)
  assert.equal(list(f.store, f.rootId, { from: t, to: t }, { limit: 50 }, { taskLevel: true }).page.total, 0)
  const hit = list(f.store, f.rootId, { from: t, to: '2026-06-01T00:00:00.001Z' }, { limit: 50 }, { taskLevel: true })
  assert.equal(hit.page.total, 8)
  assert.deepEqual(hit.data.map(row => row.findingId), page.data.map(row => row.findingId))
})

await test('02-1 sample high never enters formal high drilldown, results, groups or dashboard', async () => {
  const f = fixture({ sampleHigh: true })
  assert.deepEqual(list(f.store, f.rootId, { severity: 'high' }).data.map(row => row.findingId), [f.ids.E])
  assert.deepEqual((await results(f.store, f.rootId, { severity: 'high' })).list.rows.map(row => row.findingId), [f.ids.E])
  assert.deepEqual((await groups(f.store, f.rootId, { severity: 'high' })).groups.flatMap(group => group.items).map(row => row.findingId), [f.ids.E])
  const all = list(f.store, f.rootId, { source: 'all' })
  assert.equal(all.page.total, 10)
  assert.equal(all.summary.states.confirmed, 3)
  assert.equal(all.summary.grades.high, 1)
  assert.deepEqual(list(f.store, f.rootId, { source: 'sample' }).data.map(row => row.findingId), [f.ids.I])
  const dashboard = workbenchQuery({}, f.store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
  assert.equal(dashboard.data.findingSeverities.groups.find(group => group.severity === 'high').total, 1)
})

await test('02-2 hidden K is absent from list, search, results, groups, counts, overview, detail and notes', async () => {
  const f = fixture({ includeK: true })
  assert.equal(list(f.store, f.rootId, { source: 'all' }).page.total, 10)
  assert.equal(list(f.store, f.rootId, { source: 'all', text: 'K-SECRET' }).page.total, 0)
  assert.equal((await results(f.store, f.rootId, { source: 'all' })).list.total, 10)
  assert.equal((await results(f.store, f.rootId, { source: 'all', q: 'K-SECRET' })).list.total, 0)
  assert.equal((await groups(f.store, f.rootId, { source: 'all' })).groups.flatMap(group => group.items).some(row => row.findingId === f.ids.K), false)
  assert.equal(modeCounts(f.store, f.rootId).pentest, 10)
  assert.equal(ledgerOverview(f.store, f.rootId).total, 10)
  assert.throws(() => workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: f.ids.K } }), /not found/)
  await assert.rejects(() => workbenchCommand({}, f.store, { kind: 'finding.note.save', commandId: 'p0-k-note-0001',
    context: { rootId: f.rootId }, payload: { findingId: f.ids.K, note: 'x', expectedRevision: 0 } }), /not found/)
  const serialized = JSON.stringify({ list: list(f.store, f.rootId, { source: 'all' }), results: await results(f.store, f.rootId, { source: 'all' }) })
  assert(!serialized.includes('K-SECRET'))
})

await test('02-3 revoking access removes counts, detail and overview data immediately and restoring returns it', async () => {
  const f = fixture()
  writeFindingAccess(f.store, f.rootId, f.ids.E, { visible: false, authorized: false })
  assert.equal(list(f.store, f.rootId).page.total, 7)
  assert.equal(list(f.store, f.rootId).summary.states.confirmed, 1)
  assert.equal(list(f.store, f.rootId).summary.grades.high, 0)
  assert.equal(list(f.store, f.rootId, { source: 'all' }).page.total, 9)
  assert.throws(() => workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: f.ids.E } }), /not found/)
  assert.equal(workbenchQuery({}, f.store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } }).data.reviewSummary.states.confirmed, 1)
  writeFindingAccess(f.store, f.rootId, f.ids.E, { visible: true, authorized: true })
  assert.equal(list(f.store, f.rootId).page.total, 8)
})

await test('03-1 missing and unknown source metadata stay unverified, never formal', async () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'source-root', { mode: 'regular', target: 'https://source.example', budget: { workers: 0 } })
  registerFinding(store, 'source-root', 'pentest', { title: '明确正式', severity: 'high', sourceKind: 'formal' })
  registerFinding(store, 'source-root', 'pentest', { title: '明确样例', severity: 'high', sourceKind: 'sample' })
  const unknown = registerFinding(store, 'source-root', 'pentest', { title: '未标来源', severity: 'high' })
  store.db.prepare('DELETE FROM saker_finding_meta WHERE session_id=? AND finding_id=?').run('source-root', unknown.id)
  const page = list(store, 'source-root')
  assert.equal(page.page.total, 1)
  assert.equal(page.summary.formal, 1)
  assert.equal(page.summary.sample, 1)
  assert.equal(page.summary.unverified, 1)
  assert.equal(list(store, 'source-root', { source: 'all' }).page.total, 3)
  assert.deepEqual(list(store, 'source-root', { source: 'unverified' }).data.map(row => row.findingId), [unknown.id])
})

await test('03-2 metadata read failure propagates incomplete status instead of formal 10 or formal 0', async () => {
  const f = fixture()
  const original = f.store.db.prepare.bind(f.store.db)
  f.store.db.prepare = function (sql) {
    const statement = original(sql)
    if (!String(sql).includes('saker_finding_meta')) return statement
    return new Proxy(statement, { get(target, property, receiver) {
      if (property === 'all') return () => { throw new Error('simulated metadata read failure') }
      if (property === 'get') return () => { throw new Error('simulated metadata read failure') }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    } })
  }
  try {
    const page = list(f.store, f.rootId)
    assert.equal(page.summary.sourceComplete, false)
    assert(page.summary.sourceReadFailed >= 8)
    assert.equal(page.summary.grades, null)
    assert.notEqual(page.page.total, 10)
    const result = await results(f.store, f.rootId)
    assert.equal(result.completeness.sourceComplete, false)
    assert.equal(result.stats.sourceComplete, false)
    const detail = workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: f.ids.E } })
    assert.equal(detail.ok, true)
    assert.equal(detail.data.sourceKind, 'unverified')
    assert.match(detail.data.presentation.sourceReadError, /simulated metadata read failure/)
  } finally { f.store.db.prepare = original }
  const restored = list(f.store, f.rootId)
  assert.equal(restored.page.total, 8)
  assert.equal(restored.summary.grades.high, 1)
  assert.equal(list(f.store, f.rootId, { source: 'all' }).page.total, 10)
})

await test('03-3 formal none is distinct from unrated and invalid severity writes do not change record or seq', async () => {
  const f = fixture()
  const n = registerFinding(f.store, f.rootId, 'pentest', { title: '正式无', severity: 'medium', target: 'https://fixture.example' })
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: n.id, requestId: 'p0-none-review-0001',
    expectedFindingRevision: n.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'none',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '人工确认为无风险' }, 'fixture-user')
  assert.deepEqual(list(f.store, f.rootId, { severity: 'none' }).data.map(row => row.findingId), [n.id])
  assert(!list(f.store, f.rootId, { severity: 'unrated' }).data.some(row => row.findingId === n.id))
  const before = getFinding(f.store, f.rootId, f.ids.A)
  assert.throws(() => updateFinding(f.store, f.rootId, 'pentest', f.ids.A, { severity: 'urgent' }), /severity/)
  const after = getFinding(f.store, f.rootId, f.ids.A)
  assert.equal(after.seq, before.seq)
  assert.equal(after.severity, before.severity)
})

await test('04-1 substantive owner, system or impact change invalidates E while history stays readable', async () => {
  for (const variant of ['entity', 'system', 'impact']) {
    const f = fixture()
    const before = getFinding(f.store, f.rootId, f.ids.E)
    if (variant === 'impact') updateFinding(f.store, f.rootId, 'pentest', f.ids.E, { impact: '影响范围实质变化' })
    else saveFindingName(f.store, { rootId: f.rootId, findingId: f.ids.E, requestId: `p0-change-${variant}-0001`,
      expectedFindingRevision: before.updatedAt,
      name: { entity: variant === 'entity' ? '乙学院' : '星河学院', system: variant === 'system' ? '新系统' : '教务系统',
        location: '成绩导出功能', issueType: '信息泄露漏洞' } })
    const page = list(f.store, f.rootId)
    assert.equal(page.summary.states.review, 4, variant)
    assert.equal(page.summary.states.confirmed, 1, variant)
    assert.equal(page.summary.grades.high, 0, variant)
    assert.equal(page.summary.grades.medium, 1, variant)
    const detail = workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: f.ids.E } }).data
    assert.equal(detail.reviewState, 'review', variant)
    assert.equal(detail.formalHistory.length, 1, variant)
    assert.equal(detail.formalReview.current, false, variant)
  }
})

await test('04-2 typo alias and note edits keep E high; replacing owner cannot use alias exemption', async () => {
  const proofDir = path.join(process.env.SAKER_TMP_ROOT || process.env.TEMP || os.tmpdir(), 'saker-p0-alias-' + Date.now())
  fs.mkdirSync(proofDir, { recursive: true })
  const proofFile = path.join(proofDir, 'subject-alias-proof.txt')
  fs.writeFileSync(proofFile, '责任主体别名登记：星河学院（规范名）与星河学园（更正错字）为同一主体。合法校验正文。')
  const digest = createHash('sha256').update(fs.readFileSync(proofFile)).digest('hex')
  try {
    const f = fixture({ eEvidenceRefs: [{ kind: 'file', id: 'material-alias-proof' }] })
    f.store.db.prepare(`INSERT INTO business_materials(session_id,id,source_url,digest,record)
      VALUES(?,?,?,?,?)`).run(f.rootId, 'material-alias-proof', 'https://fixture.example/subject-alias',
      digest, JSON.stringify({ id: 'material-alias-proof', file: proofFile, digest,
        sourceUrl: 'https://fixture.example/subject-alias' }))
    const current = getFinding(f.store, f.rootId, f.ids.E)
    saveFindingName(f.store, { rootId: f.rootId, findingId: f.ids.E, requestId: 'p0-alias-0001',
      expectedFindingRevision: current.updatedAt, nonSubstantive: true,
      name: { entity: '星河学园', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } })
    const saved = readFindingPresentationMeta(f.store, f.rootId, f.ids.E).nameLatest
    assert.equal(saved.name.entity, '星河学园')
    assert.equal(saved.subjectProof.ref.id, 'material-alias-proof')
    assert.equal(saved.subjectProof.registeredDigest, digest)
    assert.equal(list(f.store, f.rootId, { severity: 'high' }).page.total, 1)
    fs.writeFileSync(proofFile, '材料已变更，不再证明星河学院与星河学园同主体。')
    assert.throws(() => saveFindingName(f.store, {
      rootId: f.rootId, findingId: f.ids.E, requestId: 'p0-alias-0002-stale',
      expectedFindingRevision: current.updatedAt, nonSubstantive: true,
      name: { entity: '星河学堂', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' },
    }), /实质变更/)
    assert.equal(list(f.store, f.rootId, { severity: 'high' }).page.total, 1)
    const after = getFinding(f.store, f.rootId, f.ids.E)
    assert.throws(() => saveFindingName(f.store, { rootId: f.rootId, findingId: f.ids.E, requestId: 'p0-alias-0002',
      expectedFindingRevision: after.updatedAt, nonSubstantive: true,
      name: { entity: '乙学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' } }), /实质变更/)
    saveFindingNote(f.store, { sessionId: f.rootId, roundId: roundOf(f.store, f.rootId), findingId: f.ids.E, body: '只补充备注', expectedRevision: 0 })
    assert.equal(list(f.store, f.rootId, { severity: 'high' }).page.total, 1)
    const dRow = list(f.store, f.rootId).data.find(row => row.findingId === f.ids.D)
    for (const ready of [false, true]) {
      const p = toFindingPresentation({ ...dRow, presentation: undefined, delivery: { ready }, deliveryState: ready ? 'ready' : 'incomplete',
        formalReview: dRow.formalReview })
      const summary = findingsSummary([{ presentation: p }], { source: 'formal', recordType: 'issue' })
      assert.equal(summary.states.confirmed, 1)
      assert.equal(summary.grades.medium, 1)
    }
  } finally {
    fs.rmSync(proofDir, { recursive: true, force: true })
  }
})

await test('04-2.3 unverified single-character entity change, clearing entity and multi-field edits cannot use alias exemption', async () => {
  const f = fixture()
  const current = getFinding(f.store, f.rootId, f.ids.E)
  const baseName = { entity: '星河学院', system: '教务系统', location: '成绩导出功能', issueType: '信息泄露漏洞' }
  for (const [label, name] of [
    ['one-character', { ...baseName, entity: '星河学园' }],
    ['empty-entity', { ...baseName, entity: '' }],
    ['multi-field', { ...baseName, entity: '星河大学', system: '财务系统', location: '报销审批页', issueType: '越权访问漏洞' }],
  ]) {
    assert.throws(
      () => saveFindingName(f.store, {
        rootId: f.rootId, findingId: f.ids.E,
        requestId: `p0-unverified-${label}-0001`,
        expectedFindingRevision: current.updatedAt, nonSubstantive: true, name,
      }),
      /实质变更/,
      label,
    )
  }
  assert.equal(list(f.store, f.rootId, { severity: 'high' }).page.total, 1)
  assert.equal(readFindingPresentationMeta(f.store, f.rootId, f.ids.E).nameLatest.name.entity, '星河学院')
})

await test('04-3 historical cutoff returns names and reviews that existed at that time only', async () => {
  const store = openStore(':memory:')
  const rootId = 'cutoff-root'
  const t1 = 1700000000000
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://cutoff.example', budget: { workers: 0 } }, t1)
  const f = registerFinding(store, rootId, 'pentest', { title: '旧题', severity: 'high', target: 'https://cutoff.example', description: '旧依据' })
  const roundId = rootId + ':' + t1
  saveFindingName(store, { rootId, findingId: f.id, roundId, requestId: 'cutoff-name-old-0001',
    expectedFindingRevision: f.updatedAt, name: { entity: '二〇二四学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  saveFindingFormalReview(store, { rootId, findingId: f.id, roundId, requestId: 'cutoff-review-old-0001',
    expectedFindingRevision: f.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '二〇二四依据' }, 'fixture-user')
  store.db.prepare('UPDATE saker_finding_names SET created_at=? WHERE session_id=? AND finding_id=?').run('2024-03-01T00:00:00.000Z', rootId, f.id)
  store.db.prepare('UPDATE saker_finding_formal_reviews SET created_at=? WHERE session_id=? AND finding_id=?').run('2024-03-01T00:00:00.000Z', rootId, f.id)
  saveFindingName(store, { rootId, findingId: f.id, roundId, requestId: 'cutoff-name-late-0001',
    expectedFindingRevision: f.updatedAt, name: { entity: '二〇二六学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  store.db.prepare('UPDATE saker_finding_names SET created_at=? WHERE session_id=? AND finding_id=? AND request_id=?')
    .run('2026-03-01T00:00:00.000Z', rootId, f.id, 'cutoff-name-late-0001')
  updateTaskProgress(store, rootId, { cancelled: true })
  archiveTaskRound(store, rootId, 'desktop-user', 1735689600000)
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://cutoff.example', question: '二轮', budget: { workers: 0 } }, 1735689700000)
  const old = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId, roundId, findingId: f.id, asOf: '2024-12-31T23:59:59.000Z' } }).data
  assert.equal(old.presentation.displayTitle, '二〇二四学院-教务系统-导出处存在信息泄露漏洞')
  assert.equal(old.reviewState, 'confirmed')
  const later = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId, roundId, findingId: f.id, asOf: '2026-12-31T23:59:59.000Z' } }).data
  assert.equal(later.presentation.displayTitle, '二〇二四学院-教务系统-导出处存在信息泄露漏洞')
  assert.equal(later.reviewState, 'confirmed')
  const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
    .get(rootId, t1)
  const withoutEnd = JSON.parse(archived.record)
  delete withoutEnd.endedAt
  store.db.prepare('UPDATE task_rounds SET record=? WHERE session_id=? AND started_at=?')
    .run(JSON.stringify(withoutEnd), rootId, t1)
  const noCutoff = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId, roundId, findingId: f.id } }).data
  assert(!noCutoff.presentation.displayTitle.includes('二〇二六学院'))
  assert.equal(noCutoff.reviewState, 'review')
  assert.equal(noCutoff.presentation.reasonCode, 'historical-cutoff-missing')
})

await test('05-1 missing basis, unknown system, missing version, bad grade and spoofed identity are rejected', async () => {
  const f = fixture()
  const finding = getFinding(f.store, f.rootId, f.ids.A)
  const base = { rootId: f.rootId, findingId: f.ids.A, expectedFindingRevision: finding.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '依据' }
  assert.throws(() => saveFindingFormalReview(f.store, { ...base, requestId: 'p0-invalid-0001', basisNote: '' }, 'fixture-user'), /依据/)
  assert.throws(() => saveFindingFormalReview(f.store, { ...base, requestId: 'p0-invalid-0002', ratingSystem: '' }, 'fixture-user'), /制度/)
  assert.throws(() => saveFindingFormalReview(f.store, { ...base, requestId: 'p0-invalid-0003', ruleVersion: '' }, 'fixture-user'), /版本/)
  assert.throws(() => saveFindingFormalReview(f.store, { ...base, requestId: 'p0-invalid-0004', formalSeverity: 'urgent' }, 'fixture-user'), /formalSeverity/)
  assert.throws(() => saveFindingFormalReview(f.store, { ...base, requestId: 'p0-invalid-0005', author: 'someone-else' }, 'fixture-user'), /身份/)
  assert.equal(readFindingFormalReviews(f.store, f.rootId, f.ids.A).length, 0)
})

await test('05-2 different rating systems are grouped and never summed as one combinable high count', async () => {
  const f = fixture()
  startTaskPolicy(f.store, 'mixed-root', { mode: 'regular', target: 'https://mixed.example', budget: { workers: 0 } })
  const a = registerFinding(f.store, 'mixed-root', 'pentest', { title: '单位制度', severity: 'high', target: 'https://mixed.example' })
  const b = registerFinding(f.store, 'mixed-root', 'pentest', { title: 'CVSS 制度', severity: 'high', target: 'https://mixed.example' })
  saveFindingFormalReview(f.store, { rootId: 'mixed-root', findingId: a.id, requestId: 'p0-mixed-review-0001',
    expectedFindingRevision: a.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '制度依据' }, 'fixture-user')
  saveFindingFormalReview(f.store, { rootId: 'mixed-root', findingId: b.id, requestId: 'p0-mixed-review-0002',
    expectedFindingRevision: b.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: 'cvss-v4.0', ruleVersion: '4.0', ratingScore: '8.0', basisNote: '制度依据' }, 'fixture-user')
  const summary = findingsSummary(list(f.store, 'mixed-root').data, { source: 'formal', recordType: 'issue' })
  assert.equal(summary.gradesCombinable, false)
  assert.equal(summary.grades, null)
  assert.equal(summary.gradeGroups.length, 2)
  assert.deepEqual(summary.gradeGroups.map(group => group.grades.high), [1, 1])
  const dashboard = workbenchQuery({}, f.store, { kind: 'dashboard.summary', context: { rootId: 'mixed-root', timezone: 'UTC' } })
  assert.equal(dashboard.data.findingSeverities.gradesCombinable, false)
  assert.equal(dashboard.data.findingSeverities.complete, true)
  assert.equal(dashboard.data.findingSeverities.groups.find(group => group.severity === 'high').total, null)
})

await test('05-3 CVSS boundaries are exact and storage rejects mismatch or excess precision', async () => {
  for (const [score, expected] of [['0', 'none'], ['0.1', 'low'], ['3.9', 'low'], ['4.0', 'medium'], ['6.9', 'medium'],
    ['7.0', 'high'], ['8.9', 'high'], ['9.0', 'critical'], ['10.0', 'critical']])
    assert.equal(parseCvssV4Score(score).derivedSeverity, expected)
  for (const bad of ['', '-1', '10.1', 'abc', '4.05', '7.55']) assert.equal(parseCvssV4Score(bad).valid, false)
  const f = fixture()
  const finding = getFinding(f.store, f.rootId, f.ids.A)
  assert.throws(() => saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: finding.id,
    requestId: 'p0-cvss-bad-0001', expectedFindingRevision: finding.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: 'cvss-v4.0',
    ruleVersion: '4.0', ratingScore: '7.8', basisNote: '评分冲突' }, 'fixture-user'), /评分|CVSS/)
  const saved = saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: finding.id,
    requestId: 'p0-cvss-good-0001', expectedFindingRevision: finding.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: 'cvss-v4.0',
    ruleVersion: '4.0', ratingScore: '7.00', basisNote: '边界评分' }, 'fixture-user')
  assert.equal(saved.formalReview.formalSeverity, 'high')
})

await test('05-4 revocation, reopen, fixed disposition and equal-time conflicting reviews are honest', async () => {
  const f = fixture()
  const current = getFinding(f.store, f.rootId, f.ids.E)
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: f.ids.E, requestId: 'p0-revoke-0001',
    expectedFindingRevision: current.updatedAt, decision: 'revoked', basisNote: '撤销理由' }, 'fixture-user')
  assert.equal(list(f.store, f.rootId).data.find(row => row.findingId === f.ids.E).reviewState, 'review')
  assert.equal(list(f.store, f.rootId).data.find(row => row.findingId === f.ids.H).finalSeverityLabel, '—')
  const hCurrent = getFinding(f.store, f.rootId, f.ids.H)
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: f.ids.H, requestId: 'p0-reopen-0001',
    expectedFindingRevision: hCurrent.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '重开确认' }, 'fixture-user')
  assert.equal(list(f.store, f.rootId).data.find(row => row.findingId === f.ids.H).reviewState, 'confirmed')
  const d = getFinding(f.store, f.rootId, f.ids.D)
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: d.id, requestId: 'p0-conflict-0001',
    expectedFindingRevision: d.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '冲突一' }, 'fixture-user')
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: d.id, requestId: 'p0-conflict-0002',
    expectedFindingRevision: d.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'low',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '冲突二' }, 'fixture-user')
  const rows = readFindingFormalReviews(f.store, f.rootId, d.id)
  f.store.db.prepare(`UPDATE saker_finding_formal_reviews SET created_at='2026-01-01T00:00:00.000Z'
    WHERE session_id=? AND finding_id=? AND review_seq>=?`).run(f.rootId, d.id, rows[1].reviewSeq)
  const detail = workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: d.id } }).data
  assert.equal(detail.reviewState, 'unknown')
  assert.equal(detail.reasonCode, 'formal-review-conflict')
})

await test('06-1 single E review read failure yields unknown and no exact zero / complete grade', async () => {
  const f = fixture()
  const original = f.store.db.prepare.bind(f.store.db)
  f.store.db.prepare = function (sql) {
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
    const page = list(f.store, f.rootId)
    assert.equal(page.summary.states.unknown, 1)
    assert.equal(page.summary.states.confirmed, 1)
    assert.equal(page.summary.grades, null)
    assert.equal(page.summary.gradeComplete, false)
    const dashboard = workbenchQuery({}, f.store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
    assert.equal(dashboard.data.findingSeverities.complete, false)
    assert.equal(dashboard.data.findingSeverities.groups.find(group => group.severity === 'high').total, null)
    const result = await results(f.store, f.rootId)
    assert.equal(result.summary.gradeComplete, false)
    assert.equal(result.stats.grades, null)
    const detail = workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: f.ids.E } })
    assert.equal(detail.ok, true)
    assert.equal(detail.data.reviewState, 'unknown')
    assert.equal(detail.data.finalSeverity, null)
    assert.match(detail.data.reviewReadError, /simulated E timeout/)
  } finally { f.store.db.prepare = original }
  const restored = list(f.store, f.rootId)
  assert.equal(restored.summary.states.unknown, 0)
  assert.equal(restored.summary.grades.high, 1)
})

await test('06-3 reference states distinguish available, unresolved, missing and none; delivery unknown is separate from incomplete', async () => {
  const store = openStore(':memory:')
  const rootId = 'ref-root'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://ref.example', budget: { workers: 0 } })
  saveTaskContext(store, rootId, { assets: [{ id: 'asset-ok', url: 'https://ref.example', inScope: true, reachable: true }], requests: [], checks: [], methods: [] })
  const none = registerFinding(store, rootId, 'pentest', { title: '无原件', severity: 'high', target: 'https://ref.example' })
  const missing = registerFinding(store, rootId, 'pentest', { title: '缺引用', severity: 'high', target: 'https://ref.example',
    evidenceRefs: [{ kind: 'asset', id: 'missing-asset' }] })
  const available = registerFinding(store, rootId, 'pentest', { title: '可查看', severity: 'high', target: 'https://ref.example',
    evidenceRefs: [{ kind: 'asset', id: 'asset-ok' }], impact: '影响', evidence: '证据', poc: 'poc', proofKind: 'access' })
  const unknownDelivery = registerFinding(store, rootId, 'pentest', { title: '待计算', severity: 'high', target: 'https://ref.example',
    evidenceRefs: [{ kind: 'asset', id: 'asset-ok' }] })
  assert.equal(list(store, rootId, { evidence: 'none' }).data.some(row => row.findingId === none.id), true)
  assert.deepEqual(list(store, rootId, { evidence: 'missing' }).data.map(row => row.findingId), [missing.id])
  assert.equal(list(store, rootId, { evidence: 'available' }).data.some(row => row.findingId === available.id), true)
  const originalGet = store.get
  store.get = { get(sessionId, id) {
    if (id === unknownDelivery.id) throw new Error('simulated delivery metadata read failure')
    return originalGet.get(sessionId, id)
  } }
  try {
    assert.equal(list(store, rootId, { evidence: 'unresolved' }).data.some(row => row.findingId === unknownDelivery.id), true)
    assert.equal(list(store, rootId, { delivery: 'unknown' }).data.some(row => row.findingId === unknownDelivery.id), true)
  } finally { store.get = originalGet }
  assert.equal(list(store, rootId, { delivery: 'incomplete' }).data.some(row => row.findingId === none.id), true)
})

await test('06-3.3 dashboard deliverable card counts only deduped formal issue units, excluding sample, info and unverified records', async () => {
  const temp = path.join(process.env.SAKER_TMP_ROOT || process.env.TEMP || os.tmpdir(), 'saker-deliverable-race-' + Date.now())
  const materialFile = path.join(temp, 'delivery-material.txt')
  fs.mkdirSync(temp, { recursive: true })
  const bytes = Buffer.from('synthetic formal delivery material\n', 'utf8')
  fs.writeFileSync(materialFile, bytes)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const store = openStore(':memory:')
  const rootId = 'deliverable-root'
  const materialId = 'delivery-material-1'
  try {
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
    store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)').run(
      rootId, materialId, 'https://fixture.example/material/delivery', digest,
      JSON.stringify({ id: materialId, file: materialFile, digest, bytes: bytes.length }),
    )
    saveTaskContext(store, rootId, {
      assets: [{ id: 'asset-ok', url: 'https://fixture.example', inScope: true, reachable: true }],
      requests: [], checks: [], methods: [],
    })
    const registerReady = (key, { sourceKind = 'formal', recordType = 'issue', mechanism = 'shared-delivery-mechanism' } = {}) => {
      const reproduction = {
        kind: 'analysis', mechanism, methodVersion: '1',
        successCriterion: 'synthetic fixture result is comparable',
        reviewSteps: 'Compare baseline and result while preserving raw evidence.',
        prerequisites: [], dependencies: [], parameters: [], steps: ['Read baseline', 'Compare result'],
        sideEffects: 'none', verification: { status: 'verified', evidenceIds: [materialId] },
        judgment: { source: 'model', basis: 'Synthetic fixture judgement for delivery counting.' },
      }
      let finding = registerFinding(store, rootId, 'pentest', {
        title: `${key} delivery fixture`, severity: 'high', target: 'https://fixture.example',
        description: `${key} basis`, sourceKind, recordType,
        evidenceRefs: [{ kind: 'file', id: materialId }], evidenceLevel: 'impact', proofKind: 'other-impact',
        impact: `${key} impact`, evidence: `${key} evidence`, reproduction,
      })
      updateFinding(store, rootId, 'pentest', finding.id, {
        status: 'verified', secondRating: 'high', secondRatingNote: 'Synthetic independent review complete',
      })
      finding = getFinding(store, rootId, finding.id)
      assert.equal(finding?.delivery?.ready, true, key)
      return finding
    }
    registerReady('D')
    registerReady('E')
    registerReady('DS', { sourceKind: 'sample', mechanism: 'decoy-sample' })
    registerReady('DI', { recordType: 'info', mechanism: 'decoy-info' })
    registerReady('DU', { sourceKind: 'unverified', mechanism: 'decoy-unverified' })
    const dashboard = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } }).data
    assert.equal(dashboard.sourceSummary.formal, 2)
    assert.equal(dashboard.deliverable, 1)
    assert.equal(dashboard.deliverableUnit, 'deduped-records')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

await test('07-1 numeric paging is stable at 0/1/50/51/100/101/163 and clamps overflow to the nearest page', async () => {
  for (const count of [0, 1, 50, 51, 100, 101, 163]) {
    const store = openStore(':memory:')
    startTaskPolicy(store, 'page-root', { mode: 'regular', target: 'https://page.example', budget: { workers: 0 } })
    for (let i = 0; i < count; i += 1)
      registerFinding(store, 'page-root', 'pentest', { title: '行 ' + i, severity: 'high', target: 'https://page.example' })
    const p1 = list(store, 'page-root', {}, { limit: 50, number: 1 })
    assert.equal(p1.page.total, count)
    assert.equal(p1.page.pages, Math.max(1, Math.ceil(count / 50)))
    assert.equal(p1.data.length, Math.min(50, count))
    if (count > 50) {
      const p2 = list(store, 'page-root', {}, { limit: 50, number: 2 })
      assert.equal(p2.data.length, Math.min(50, count - 50))
      assert.equal(new Set([...p1.data, ...p2.data].map(row => row.findingId)).size, Math.min(100, count))
    }
    if (count > 0) assert.equal(list(store, 'page-root', {}, { limit: 50, number: 99 }).page.page, p1.page.pages)
  }
})

await test('07-2/07-3 export client guards duplicate rows, version drift, missing pages and stale downloads', async () => {
  const source = fs.readFileSync(new URL('../src/client/index.js', import.meta.url), 'utf8')
  for (const phrase of ['导出结果出现重复记录', '导出期间结果版本发生变化', '第 " + n + " 页数量异常',
    '导出结果不完整，已中止', '预览已失效，已阻止下载', '来源元数据读取失败，统计不可用，已阻止导出'])
    assert(source.includes(phrase), phrase)
})

await test('08-1/08-2 titles preserve long tails, remove duplicate suffix, keep info neutral and redact contacts', async () => {
  assert.equal(formatFindingTitle({ entity: '云桥', system: '云桥系统系统', location: '导出处处', issueType: '信息泄露漏洞漏洞', confirmed: true }),
    '云桥-云桥系统-导出处存在信息泄露漏洞')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: '教务系统', location: '公告页', recordType: 'info' }),
    '星河学院-教务系统-公告页-信息记录')
  assert.equal(formatFindingTitle({ entity: '星河学院', system: 'Cloud-API', location: '登录', issueType: 'SQL注入漏洞', confirmed: false }),
    '星河学院-Cloud-API系统-登录处疑似存在SQL注入问题')
  const longLocation = '长位置' + '乙'.repeat(540)
  const long = toFindingPresentation({ sessionId: 's', findingId: 'f553', title: '原题', severity: 'high', sourceKind: 'formal', recordType: 'issue' }, {
    nameMeta: { entity: '星河学院', system: '教务系统', location: longLocation, issueType: '信息泄露漏洞' },
    formalReview: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '依据' },
  })
  assert(long.displayTitle.length >= 553)
  assert(long.displayTitle.endsWith('信息泄露漏洞'))
  const sensitive = toFindingPresentation({ sessionId: 's', findingId: 'f1',
    title: '电话 13800138000 邮箱 demo@example.org Authorization: Bearer SECRET', severity: 'high',
    sourceKind: 'formal', recordType: 'issue' }, { nameMeta: { entity: '联系 13800138000', system: 'demo@example.org', location: 'x', issueType: '信息泄露漏洞' } })
  assert(!sensitive.displayTitle.includes('13800138000'))
  assert(!sensitive.displayTitle.includes('demo@example.org'))
  assert(!sensitive.originalTitle.includes('13800138000'))
  assert(!sensitive.originalTitle.includes('SECRET'))
})

await test('09-1 two store handles conflict on stale revisions while independent note edits merge', async () => {
  const temp = path.join(process.env.SAKER_TMP_ROOT || process.env.TEMP || os.tmpdir(), 'saker-p0-race-' + Date.now())
  fs.mkdirSync(temp, { recursive: true })
  const dbFile = path.join(temp, 'results.db')
  let a, b
  try {
    a = openStore(dbFile)
    b = openStore(dbFile)
    startTaskPolicy(a, 'race-root', { mode: 'regular', target: 'https://race.example', budget: { workers: 0 } })
    const f = registerFinding(a, 'race-root', 'pentest', { title: '并发原题', severity: 'high', target: 'https://race.example' })
    const aFinding = getFinding(a, 'race-root', f.id)
    const bFinding = getFinding(b, 'race-root', f.id)
    const bBasis = readFindingPresentationMeta(b, 'race-root', f.id).versionedBasisDigest
    saveFindingName(a, { rootId: 'race-root', findingId: f.id, requestId: 'p0-race-name-0001',
      expectedFindingRevision: aFinding.updatedAt, expectedNameRevision: 0,
      name: { entity: '甲单位', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
    assert.throws(() => saveFindingName(b, { rootId: 'race-root', findingId: f.id, requestId: 'p0-race-name-0002',
      expectedFindingRevision: bFinding.updatedAt, expectedNameRevision: 0,
      name: { entity: '乙单位', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } }), /名称已在另一窗口更新/)
    const note = saveFindingNote(b, { sessionId: 'race-root', roundId: roundOf(b, 'race-root'), findingId: f.id, body: '窗口 B 备注', expectedRevision: 0 })
    assert.equal(note.note.revision, 1)
    assert.equal(readFindingPresentationMeta(a, 'race-root', f.id).nameLatest.name.entity, '甲单位')
    saveFindingFormalReview(a, { rootId: 'race-root', findingId: f.id, requestId: 'p0-race-review-0001',
      expectedFindingRevision: aFinding.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
      ratingSystem: '校规甲', ruleVersion: '1', basisNote: '窗口 A 结论' }, 'fixture-user')
    assert.throws(() => saveFindingFormalReview(b, { rootId: 'race-root', findingId: f.id, requestId: 'p0-race-review-0002',
      expectedFindingRevision: bFinding.updatedAt, expectedBasisDigest: bBasis,
      decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium',
      ratingSystem: '校规甲', ruleVersion: '1', basisNote: '窗口 B 旧版结论' }, 'fixture-user'), /依据已变化|另一窗口更新/)
  } finally {
    try { a?.close() } catch {}
    try { b?.close() } catch {}
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

await test('09-2/09-3 request lookup is read-only, same request same content is idempotent, different content or revoked access is rejected', async () => {
  const f = fixture()
  const finding = getFinding(f.store, f.rootId, f.ids.A)
  const first = saveFindingName(f.store, { rootId: f.rootId, findingId: finding.id, requestId: 'p0-idem-0001',
    expectedFindingRevision: finding.updatedAt, expectedNameRevision: 0,
    name: { entity: '甲学院', system: '系统', location: '位置', issueType: '漏洞' } })
  assert.equal(first.idempotent, false)
  const replay = saveFindingName(f.store, { rootId: f.rootId, findingId: finding.id, requestId: 'p0-idem-0001',
    expectedFindingRevision: finding.updatedAt, expectedNameRevision: 0,
    name: { entity: '甲学院', system: '系统', location: '位置', issueType: '漏洞' } })
  assert.equal(replay.idempotent, true)
  assert.throws(() => saveFindingName(f.store, { rootId: f.rootId, findingId: finding.id, requestId: 'p0-idem-0001',
    expectedFindingRevision: finding.updatedAt, expectedNameRevision: 0,
    name: { entity: '乙学院', system: '系统', location: '位置', issueType: '漏洞' } }), /请求 ID/)
  const lookup = workbenchQuery({}, f.store, { kind: 'findings.name-request',
    context: { rootId: f.rootId, findingId: finding.id, requestId: 'p0-idem-0001' } })
  assert.equal(lookup.data.found, true)
  assert.equal(lookup.data.record.name.entity, '甲学院')
  const detail = workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: finding.id } })
  assert.equal(detail.data.nameLatest.name.entity, '甲学院')
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_names WHERE session_id=? AND finding_id=?').get(f.rootId, finding.id).n, 1)
  writeFindingAccess(f.store, f.rootId, finding.id, { visible: false, authorized: false })
  assert.throws(() => saveFindingName(f.store, { rootId: f.rootId, findingId: finding.id, requestId: 'p0-idem-0002',
    expectedFindingRevision: finding.updatedAt, expectedNameRevision: 1,
    name: { entity: '甲学院', system: '系统', location: '位置2', issueType: '漏洞' } }), /finding not found/)
})

await test('host context proxies that throw for uninjected services do not break finding queries or saves', async () => {
  const f = fixture()
  const hostile = new Proxy({}, { get() { throw new Error('cannot get property without inject') } })
  const page = workbenchQuery(hostile, f.store, { kind: 'findings.list', context: { rootId: f.rootId, taskLevel: true }, filter: {}, page: { limit: 50 } })
  assert.equal(page.page.total, 8)
  assert.doesNotThrow(() => workbenchQuery(hostile, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: f.ids.E } }))
})

console.log(failed ? `\n${failed} finding P0 remediation checks failed` : '\nfinding P0 remediation checks passed')
process.exitCode = failed ? 1 : 0
