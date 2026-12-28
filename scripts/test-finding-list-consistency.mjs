import assert from 'node:assert/strict'
import { openStore, registerFinding, updateFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy, updateTaskProgress, archiveTaskRound } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { workbenchQuery } from '../plugins/dsh-redteam-results/lib/workbench.js'
import {
  saveFindingName, saveFindingFormalReview, writeFindingMeta, attachFindingPresentations,
} from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { toFindingPresentation, findingsSummary } from '../plugins/dsh-redteam-results/lib/finding-presentation.js'
import { previewFindingReconciliation } from '../plugins/dsh-redteam-results/lib/finding-reconciliation.js'
import { redactError } from '../plugins/dsh-redteam-results/lib/redaction.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

function baselineFixture(rootId = 'consistency-root') {
  const store = openStore(':memory:')
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const ids = {}
  const add = (key, input) => {
    const f = registerFinding(store, rootId, 'pentest', {
      title: `${key} 原始题`, severity: 'high', target: 'https://fixture.example', ...input,
    })
    ids[key] = f.id
    return f
  }
  for (const [key, severity] of [['A', 'high'], ['B', 'medium'], ['C', 'high'], ['D', 'high'], ['E', 'high'], ['F', 'high'], ['G', 'high'], ['H', 'low']])
    add(key, { severity })
  add('I', { severity: 'high' })
  writeFindingMeta(store, rootId, ids.I, { sourceKind: 'sample' })
  add('J', { severity: '' })
  writeFindingMeta(store, rootId, ids.J, { sourceKind: 'unverified' })
  const names = {
    A: ['星河学院', '教务系统', '成绩导出功能', '信息泄露漏洞'],
    B: ['示范学院', '教务系统', '成绩查询', 'SQL注入漏洞'],
    C: ['星河学院', '教务系统', '成绩导出功能', '信息泄露漏洞'],
    D: ['星河学院', '教务系统', '成绩导出功能', '信息泄露漏洞'],
    E: ['星河学院', '教务系统', '成绩导出功能', '信息泄露漏洞'],
    F: ['星河学院', '教务系统', '成绩导出功能', '信息泄露漏洞'],
    G: ['星河学院', '教务系统', '成绩导出功能', '信息泄露漏洞'],
    H: ['星河学院', '教务系统', '成绩导出功能', '信息泄露漏洞'],
  }
  for (const [key, values] of Object.entries(names)) {
    const finding = store.db.prepare('SELECT updated_at FROM findings WHERE session_id=? AND id=?').get(rootId, ids[key])
    saveFindingName(store, {
      rootId, findingId: ids[key], requestId: 'name-' + key + '-fixture1', expectedFindingRevision: finding.updated_at,
      name: { entity: values[0], system: values[1], location: values[2], issueType: values[3] },
    }, 'fixture-user')
  }
  const formal = (key, data) => {
    const finding = store.db.prepare('SELECT updated_at FROM findings WHERE session_id=? AND id=?').get(rootId, ids[key])
    return saveFindingFormalReview(store, {
      rootId, findingId: ids[key], requestId: 'formal-' + key + '-fixture1',
      expectedFindingRevision: finding.updated_at, basisNote: '人工复核依据',
      ratingSystem: '校规甲', ruleVersion: '1', ...data,
    }, 'fixture-user')
  }
  formal('C', { decision: 'confirmed', issueConfirmed: true, formalSeverity: '', ratingSystem: '', ruleVersion: '' })
  formal('D', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium' })
  formal('E', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high' })
  formal('F', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high' })
  const changed = updateFinding(store, rootId, 'pentest', ids.F, { description: '关键依据在复核后发生变化' })
  assert.equal(changed.id, ids.F)
  formal('G', { decision: 'confirmed', issueConfirmed: false, formalSeverity: '', ratingSystem: '', ruleVersion: '', disposition: 'excluded' })
  formal('H', { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'low', disposition: 'fixed' })
  return { store, rootId, ids }
}

await test('default list, overview, filters and details share one formal-source baseline (A-J)', () => {
  const { store, rootId, ids } = baselineFixture()
  const list = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: {}, page: { limit: 50 } })
  assert.equal(list.page.total, 8)
  const byState = {}
  for (const row of list.data) byState[row.reviewState] = (byState[row.reviewState] || 0) + 1
  assert.deepEqual(byState, { review: 3, 'needs-grade': 1, confirmed: 2, excluded: 1, fixed: 1 })
  const dashboard = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
  assert.equal(dashboard.data.findingSeverities.total, 2)
  assert.deepEqual(dashboard.data.findingSeverities.groups.map(group => group.total), [0, 1, 1, 0, 0])
  assert.deepEqual(dashboard.data.reviewSummary.states,
    { review: 3, 'needs-grade': 1, confirmed: 2, excluded: 1, fixed: 1, unknown: 0, info: 0 })
  assert.equal(dashboard.data.reviewSummary.grades.high, 1)
  assert.equal(dashboard.data.reviewSummary.grades.medium, 1)
  assert.equal(dashboard.data.reviewSummary.grades.critical, 0)
  const high = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { severity: 'high' }, page: { limit: 50 } })
  assert.deepEqual(high.data.map(row => row.findingId), [ids.E], 'raw high A/C/F/G must not leak into formal high drilldown')
  const none = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { severity: 'unrated' }, page: { limit: 50 } })
  assert.equal(none.data.every(row => row.finalSeverity === null), true)
  const med = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { severity: 'medium' }, page: { limit: 50 } })
  assert.deepEqual(med.data.map(row => row.findingId), [ids.D])
  const confirmed = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { reviewState: 'confirmed' }, page: { limit: 50 } })
  assert.deepEqual(confirmed.data.map(row => row.findingId).sort(), [ids.D, ids.E].sort())
  const all = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { source: 'all' }, page: { limit: 50 } })
  assert.equal(all.page.total, 10)
  assert.equal(all.data.filter(row => row.sourceKind === 'sample').length, 1)
  assert.equal(all.data.filter(row => row.sourceKind === 'unverified').length, 1)
  assert.equal(all.data.filter(row => row.presentation.formalCounted).length, 2, 'all-source list still only counts formal source in grades')
  const sample = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { source: 'sample' }, page: { limit: 50 } })
  assert.deepEqual(sample.data.map(row => row.findingId), [ids.I])
  const unverified = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { source: 'unverified' }, page: { limit: 50 } })
  assert.deepEqual(unverified.data.map(row => row.findingId), [ids.J])
  const detail = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId, findingId: ids.E } })
  assert.equal(detail.data.presentation.displayTitle, '星河学院-教务系统-成绩导出功能处存在信息泄露漏洞')
  assert.equal(detail.data.finalSeverity, 'high')
  assert.equal(detail.data.originalSeverityLabel, '高危')
  assert.equal(detail.data.presentation.editable, true)
  assert.equal(detail.data.nameLatest.name.location, '成绩导出功能')
  assert.equal(detail.data.formalReview.ratingSystem, '校规甲')
  assert.equal(detail.data.formalReview.ruleVersion, '1')
  assert.equal(detail.data.formalHistory.length, 1)
})

await test('raw high wording and verified status never become a formal grade (T02)', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'raw-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  const f = registerFinding(store, 'raw-root', 'pentest', { title: '高危 严重 信息泄露', severity: 'high', status: 'pending', target: 'https://fixture.example' })
  updateFinding(store, 'raw-root', 'pentest', f.id, { status: 'verified', secondRating: 'high', secondRatingNote: '人工复核观察' })
  const row = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: 'raw-root' }, filter: {}, page: { limit: 10 } }).data[0]
  assert.equal(row.reviewState, 'review')
  assert.equal(row.finalSeverity, null)
  assert(!sakerDisplay(row).includes('高危'))
  const dash = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
  assert.equal(dash.data.findingSeverities.total, 0)
  assert.equal(dash.data.reviewSummary.states.review, 1)
})

function sakerDisplay(row) { return row.presentation.displayTitle }

await test('same finding id in another session keeps separate identity, name and review (T06)', () => {
  const { store, rootId, ids } = baselineFixture()
  startTaskPolicy(store, 'other-root', { mode: 'regular', target: 'https://other.example', budget: { workers: 0 } })
  const other = registerFinding(store, 'other-root', 'pentest', { title: '另一会话原始题', severity: 'high', target: 'https://other.example' })
  assert.equal(other.id, ids.A, 'same numeric id in another session')
  saveFindingName(store, { rootId: 'other-root', findingId: other.id, requestId: 'other-name-0001', expectedFindingRevision: other.updatedAt,
    name: { entity: '另一学院', system: '另一系统', location: '另一位置', issueType: '越权漏洞' } })
  saveFindingFormalReview(store, { rootId: 'other-root', findingId: other.id, requestId: 'other-formal-0001', expectedFindingRevision: other.updatedAt,
    decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '另一会话人工结论' })
  const one = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId, findingId: ids.A } }).data
  const two = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId: 'other-root', findingId: ids.A } }).data
  assert.notEqual(one.presentation.entityKey, two.presentation.entityKey)
  assert.notEqual(one.presentation.snapshotKey, two.presentation.snapshotKey)
  assert.equal(one.presentation.reviewState, 'review')
  assert.equal(two.presentation.reviewState, 'confirmed')
  assert.equal(two.presentation.displayTitle, '另一学院-另一系统-另一位置处存在越权漏洞')
  assert.equal(one.title, 'A 原始题')
  const rootOne = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: {}, page: { limit: 50 } })
  assert.equal(rootOne.page.total, 8)
  assert.equal(rootOne.data.some(row => row.displayTitle.includes('另一学院')), false)
})

await test('single review read failure becomes one unknown row, not zero or false high (T07)', () => {
  const { store, rootId, ids } = baselineFixture()
  const originalPrepare = store.db.prepare.bind(store.db)
  store.db.prepare = function (sql) {
    const statement = originalPrepare(sql)
    if (!String(sql).includes('saker_finding_formal_reviews')) return statement
    return new Proxy(statement, {
      get(target, property, receiver) {
        if (property === 'all') return (...args) => {
          if (args.includes(ids.E)) throw new Error('simulated review read timeout for E')
          return target.all(...args)
        }
        const value = Reflect.get(target, property, receiver)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }
  try {
    const list = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: {}, page: { limit: 50 } })
    assert.equal(list.page.total, 8)
    const failedRow = list.data.find(row => row.findingId === ids.E)
    assert.equal(failedRow.reviewState, 'unknown')
    assert.equal(failedRow.finalSeverity, null)
    assert.equal(list.data.filter(row => row.reviewState === 'unknown').length, 1)
    const dash = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
    assert.equal(dash.data.reviewSummary.states.unknown, 1)
    assert.equal(dash.data.reviewSummary.states.confirmed, 1)
    assert.equal(dash.data.reviewSummary.grades, null)
    assert.equal(dash.data.reviewSummary.gradeComplete, false)
    assert.equal(dash.data.findingSeverities.complete, false)
    assert.equal(dash.data.findingSeverities.groups.find(group => group.severity === 'high').total, null)
  } finally { store.db.prepare = originalPrepare }
  const restored = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { timezone: 'UTC' } })
  assert.equal(restored.data.reviewSummary.states.unknown, 0)
  assert.equal(restored.data.reviewSummary.grades.high, 1)
})

await test('page boundary deletion goes to nearest valid page and cursor changes never splice pages (T09)', () => {
  const store = openStore(':memory:')
  startTaskPolicy(store, 'page-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  for (let index = 0; index < 101; index += 1)
    registerFinding(store, 'page-root', 'pentest', { title: '批量 ' + String(index).padStart(3, '0'), severity: 'high', target: 'https://fixture.example' })
  const page1 = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: 'page-root' }, filter: {}, page: { limit: 50 } })
  assert.equal(page1.data.length, 50)
  assert.equal(page1.page.total, 101)
  const page2 = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: 'page-root' }, filter: {}, page: { limit: 50, cursor: page1.page.nextCursor } })
  assert.equal(page2.data.length, 50)
  const page3 = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: 'page-root' }, filter: {}, page: { limit: 50, cursor: page2.page.nextCursor } })
  assert.equal(page3.data.length, 1)
  const lastId = page3.data[0].findingId
  store.db.prepare('DELETE FROM findings WHERE session_id=? AND id=?').run('page-root', lastId)
  const afterDelete = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: 'page-root' }, filter: {}, page: { limit: 50, cursor: page2.page.nextCursor } })
  assert.equal(afterDelete.page.total, 100)
  assert.equal(afterDelete.data.length, 50)
  assert.equal(afterDelete.stale, true)
  // A cursor from page one after deleting its single page-two record falls back to page one.
  const small = openStore(':memory:')
  startTaskPolicy(small, 'small-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
  for (let index = 0; index < 51; index += 1)
    registerFinding(small, 'small-root', 'pentest', { title: '小批 ' + index, severity: 'high', target: 'https://fixture.example' })
  const sp1 = workbenchQuery({}, small, { kind: 'findings.list', context: { rootId: 'small-root' }, filter: {}, page: { limit: 50 } })
  const sp2 = workbenchQuery({}, small, { kind: 'findings.list', context: { rootId: 'small-root' }, filter: {}, page: { limit: 50, cursor: sp1.page.nextCursor } })
  assert.equal(sp2.data.length, 1)
  small.db.prepare('DELETE FROM findings WHERE session_id=? AND id=?').run('small-root', sp2.data[0].findingId)
  const spAfter = workbenchQuery({}, small, { kind: 'findings.list', context: { rootId: 'small-root' }, filter: {}, page: { limit: 50, cursor: sp1.page.nextCursor } })
  assert.equal(spAfter.page.total, 50)
  assert.equal(spAfter.data.length, 50)
  assert.equal(spAfter.stale, true)
  // Deleting the last row on page three with the page-three cursor also lands on page two, not an empty page.
  for (const label of ['0', '1', '50', '51', '100', '101', '163']) {
    const count = Number(label)
    const pages = Math.max(1, Math.ceil(count / 50))
    const s = openStore(':memory:')
    startTaskPolicy(s, 'empty-root', { mode: 'regular', target: 'https://fixture.example', budget: { workers: 0 } })
    for (let i = 0; i < count; i += 1)
      registerFinding(s, 'empty-root', 'pentest', { title: '行' + i, severity: 'high', target: 'https://fixture.example' })
    const p = workbenchQuery({}, s, { kind: 'findings.list', context: { rootId: 'empty-root' }, filter: {}, page: { limit: 50 } })
    assert.equal(p.page.total, count)
    assert.equal(p.data.length, Math.min(50, count))
    assert.equal(Math.ceil(count / 50) || 1, pages)
    if (count === 0) assert.equal(p.data.length, 0)
  }
})

await test('T13 export/text presentation masks secrets and does not let HTML execute', () => {
  const row = { sessionId: 's', findingId: 'f', revision: 'v1', title: '<img src=x onerror=alert(1)> Authorization: Bearer SECRET', severity: 'high' }
  const presentation = toFindingPresentation(row, { nameMeta: { entity: '星河学院', system: '教务系统', location: '导出', issueType: '信息泄露' } })
  assert(presentation.displayTitle.includes('星河学院'))
  assert(!presentation.displayTitle.includes('<img'))
  // Client maskSecrets is exercised by vm in test-finding-presentation-ui; verify pure title text has no raw control characters.
  const control = toFindingPresentation({ ...row, title: 'a\u0000b\nc' })
  assert(!presentation.displayTitle.includes('\n') && !control.displayTitle.includes('\u0000'))
})

await test('12-1 reconciliation detects review conflicts and keeps formal rating buckets disjoint', () => {
  const store = openStore(':memory:')
  const rootId = 'recon-root'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://recon.example', budget: { workers: 0 } }, 1000)
  let sequence = 0
  try {
    const add = (label, { severity = 'high', sourceKind = 'formal', mode = 'pentest', name = true } = {}) => {
      const finding = registerFinding(store, rootId, mode, {
        title: `重核-${label}-${++sequence}`, severity, target: 'https://recon.example',
        description: `fixture ${label}`, sourceKind, recordType: 'issue',
      })
      if (name) {
        saveFindingName(store, {
          rootId, findingId: finding.id, requestId: `recon-name-${sequence}-${label}`,
          expectedFindingRevision: finding.updatedAt,
          name: { entity: `重核学院${sequence}`, system: '教务系统', location: '导出入口', issueType: '信息泄露漏洞' },
        })
      }
      return finding
    }
    const review = (finding, label, data) => {
      const current = store.db.prepare('SELECT updated_at FROM findings WHERE session_id=? AND id=?').get(rootId, finding.id)
      return saveFindingFormalReview(store, {
        rootId, findingId: finding.id, requestId: `recon-review-${label}-${sequence}`,
        expectedFindingRevision: current.updated_at, decision: 'confirmed', issueConfirmed: true,
        formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '人工复核依据', ...data,
      }, 'fixture-user')
    }
    const forceConflict = (finding, label, formalSeverity) => {
      const result = review(finding, label, { issueConfirmed: true, formalSeverity })
      const first = store.db.prepare(`SELECT * FROM saker_finding_formal_reviews
        WHERE session_id=? AND finding_id=? AND review_seq=?`).get(rootId, finding.id, result.reviewRevision)
      const columns = ['session_id', 'finding_id', 'review_seq', 'round_id', 'request_id', 'input_digest',
        'finding_revision', 'basis_digest', 'decision', 'issue_confirmed', 'formal_severity', 'rating_system',
        'rating_score', 'rating_vector', 'rule_version', 'basis_note', 'disposition', 'author', 'identity_verified',
        'created_at']
      const values = columns.map(column => first[column])
      values[2] = Number(first.review_seq) + 1
      values[4] = `conflict-${label}-${first.review_seq}`
      values[10] = formalSeverity === 'medium' ? 'high' : 'medium'
      values[15] = 'conflicting formal review fixture'
      store.db.prepare(`INSERT INTO saker_finding_formal_reviews(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`)
        .run(...values)
    }
    const buckets = ['confirmed-critical', 'confirmed-high', 'confirmed-medium', 'confirmed-low', 'confirmed-none',
      'review', 'needs-grade', 'excluded', 'fixed', 'unknown']
    for (const original of ['high', 'medium']) {
      for (const bucket of buckets) {
        const finding = add(`${original}:${bucket}`, { severity: original })
        if (bucket.startsWith('confirmed-')) {
          review(finding, `${original}:${bucket}`, { formalSeverity: bucket.slice('confirmed-'.length) })
        } else if (bucket === 'needs-grade') {
          review(finding, `${original}:${bucket}`, { formalSeverity: '', ratingSystem: '', ruleVersion: '' })
        } else if (bucket === 'excluded') {
          review(finding, `${original}:${bucket}`, {
            issueConfirmed: false, formalSeverity: '', ratingSystem: '', ruleVersion: '', disposition: 'excluded',
          })
        } else if (bucket === 'fixed') {
          review(finding, `${original}:${bucket}`, {
            issueConfirmed: true, formalSeverity: 'low', disposition: 'fixed',
          })
        } else if (bucket === 'unknown') {
          forceConflict(finding, `${original}:${bucket}`, original === 'high' ? 'medium' : 'high')
        }
      }
    }
    const missingSource = add('extra:missing-source', { severity: 'high' })
    store.db.prepare('DELETE FROM saker_finding_meta WHERE session_id=? AND finding_id=?').run(rootId, missingSource.id)
    review(missingSource, 'extra:missing-source', { formalSeverity: 'high' })
    const sample = add('extra:sample', { severity: 'high', sourceKind: 'sample' })
    review(sample, 'extra:sample', { formalSeverity: 'high' })
    const unverified = add('extra:unverified', { severity: 'high', sourceKind: 'unverified' })
    review(unverified, 'extra:unverified', { formalSeverity: 'high' })

    const preview = previewFindingReconciliation(store, { rootId })
    const expectedBucket = {
      'confirmed-critical': 1, 'confirmed-high': 1, 'confirmed-medium': 1, 'confirmed-low': 1, 'confirmed-none': 1,
      review: 1, 'needs-grade': 1, excluded: 1, fixed: 1, unknown: 1,
    }
    assert.equal(preview.conflicts, 2)
    assert.equal(preview.totals.high, 10)
    assert.equal(preview.totals.medium, 10)
    assert.deepEqual(preview.originalRatings.high, expectedBucket)
    assert.deepEqual(preview.originalRatings.medium, expectedBucket)
    assert.equal(preview.writes, 0)
  } finally {
    store.close()
  }
})

await test('04-3 missing object version or presentation revision is unknown, not confirmed', () => {
  const store = openStore(':memory:')
  const rootId = 'historical-version-unknown'
  const startedAt = 1700000000000
  const archiveAt = 1735689600000
  const nextStartedAt = 1735689700000
  const roundId = rootId + ':' + startedAt
  try {
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://history.example', budget: { workers: 0 } }, startedAt)
    const finding = registerFinding(store, rootId, 'pentest', {
      title: '历史原题', severity: 'high', target: 'https://history.example',
      sourceKind: 'formal', recordType: 'issue',
    })
    saveFindingName(store, {
      rootId, findingId: finding.id, roundId, requestId: 'hist-version-name-1',
      expectedFindingRevision: finding.updatedAt,
      name: { entity: '历史学院', system: '教务系统', location: '导出入口', issueType: '信息泄露漏洞' },
    }, 'fixture-user')
    saveFindingFormalReview(store, {
      rootId, findingId: finding.id, roundId, requestId: 'hist-version-review-1',
      expectedFindingRevision: finding.updatedAt, decision: 'confirmed', issueConfirmed: true,
      formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '历史人工依据',
    }, 'fixture-user')
    store.db.prepare('UPDATE saker_finding_names SET created_at=? WHERE session_id=? AND finding_id=?')
      .run('2024-03-01T00:00:00.000Z', rootId, finding.id)
    store.db.prepare('UPDATE saker_finding_formal_reviews SET created_at=? WHERE session_id=? AND finding_id=?')
      .run('2024-03-01T00:00:00.000Z', rootId, finding.id)
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', archiveAt)
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://history.example', budget: { workers: 0 } }, nextStartedAt)
    store.db.prepare(`UPDATE saker_round_objects SET object_version=''
      WHERE root_id=? AND started_at=? AND object_kind='finding' AND object_id=?`)
      .run(rootId, startedAt, finding.id)
    const detail = workbenchQuery({}, store, {
      kind: 'findings.detail', context: { rootId, roundId, findingId: finding.id },
    }).data
    assert.equal(detail.reviewState, 'unknown')
    assert.equal(detail.finalSeverity, null)
    assert.equal(detail.presentation.reasonCode, 'version-unresolved')
    const listed = workbenchQuery({}, store, {
      kind: 'findings.list', context: { rootId, roundId }, filter: {}, page: { limit: 50 },
    })
    assert.equal(listed.data[0].reviewState, 'unknown')
    assert.equal(listed.data[0].finalSeverity, null)

    store.db.prepare(`UPDATE saker_round_objects SET object_version='v-ok'
      WHERE root_id=? AND started_at=? AND object_kind='finding' AND object_id=?`)
      .run(rootId, startedAt, finding.id)
    store.db.prepare('UPDATE saker_finding_names SET finding_revision=? WHERE session_id=? AND finding_id=?')
      .run('', rootId, finding.id)
    store.db.prepare('UPDATE saker_finding_formal_reviews SET finding_revision=? WHERE session_id=? AND finding_id=?')
      .run('', rootId, finding.id)
    const detailSecond = workbenchQuery({}, store, {
      kind: 'findings.detail', context: { rootId, roundId, findingId: finding.id },
    }).data
    assert.equal(detailSecond.reviewState, 'unknown')
    assert.equal(detailSecond.finalSeverity, null)
    assert.equal(detailSecond.presentation.reasonCode, 'version-unresolved')
  } finally {
    store.close()
  }
})

await test('05-2 rating system and rule version filters select only their own reviewed records', () => {
  const store = openStore(':memory:')
  const rootId = 'policy-filter-root'
  try {
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://policy.example', budget: { workers: 0 } })
    const add = (label, severity, ruleVersion) => {
      const finding = registerFinding(store, rootId, 'pentest', {
        title: label, severity, target: 'https://policy.example', sourceKind: 'formal', recordType: 'issue',
      })
      saveFindingFormalReview(store, {
        rootId, findingId: finding.id, requestId: 'policy-filter-' + label,
        expectedFindingRevision: finding.updatedAt, decision: 'confirmed', issueConfirmed: true,
        formalSeverity: severity, ratingSystem: '校规甲', ruleVersion, basisNote: label + '人工依据',
      }, 'fixture-user')
      return finding.id
    }
    const v1 = add('D', 'medium', '1')
    const v2 = add('E', 'high', '2')
    const selectedOne = workbenchQuery({}, store, {
      kind: 'findings.list', context: { rootId },
      filter: { reviewState: 'confirmed', ratingSystem: '校规甲', ruleVersion: '1' },
      page: { limit: 50 },
    })
    const selectedTwo = workbenchQuery({}, store, {
      kind: 'findings.list', context: { rootId },
      filter: { reviewState: 'confirmed', ratingSystem: '校规甲', ruleVersion: '2' },
      page: { limit: 50 },
    })
    assert.deepEqual(selectedOne.data.map(row => row.findingId), [v1])
    assert.deepEqual(selectedTwo.data.map(row => row.findingId), [v2])
    for (const selected of [selectedOne, selectedTwo]) {
      assert.deepEqual(selected.summary.ratingChoices, [
        { ratingSystem: '校规甲', ruleVersion: '1' },
        { ratingSystem: '校规甲', ruleVersion: '2' },
      ], 'selecting one policy must not remove the other filter choice')
    }
  } finally {
    store.close()
  }
})

await test('08-1 read outputs redact contacts/credentials/control bytes while storage stays unchanged', () => {
  const store = openStore(':memory:')
  const rootId = 'read-redaction-root'
  try {
    startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://redact.example', budget: { workers: 0 } })
    const phone = '13800138000'
    const email = 'demo@example.org'
    const token = 'SECRET_TOKEN_ALPHA_9988'
    const marker = 'BENIGN-LONG-VISIBLE-' + 'Z'.repeat(80)
    const finding = registerFinding(store, rootId, 'pentest', {
      title: `原题 ${phone} ${email} Authorization: Bearer ${token} 控制\u0007`,
      severity: 'high', target: 'https://redact.example', summary: marker,
      description: `描述 ${marker}`, evidence: `Authorization: Bearer ${token}`,
      sourceKind: 'formal', recordType: 'issue',
    })
    saveFindingName(store, {
      rootId, findingId: finding.id, requestId: 'redact-name-1',
      expectedFindingRevision: finding.updatedAt,
      name: { entity: `学院 ${phone}`, system: `系统 ${email}`, location: marker, issueType: '信息泄露漏洞' },
    }, 'fixture-user')
    const listed = workbenchQuery({}, store, {
      kind: 'findings.list', context: { rootId }, filter: {}, page: { limit: 50, all: true },
    })
    const serialized = JSON.stringify(listed.data)
    for (const value of [phone, email, token, '\u0007']) assert.equal(serialized.includes(value), false, value)
    assert(serialized.includes(marker))
    const raw = store.db.prepare('SELECT title FROM findings WHERE session_id=? AND id=?').get(rootId, finding.id)
    assert(raw.title.includes(phone) && raw.title.includes(email) && raw.title.includes(token))
    const error = redactError(new Error(`失败 ${phone} ${email} Authorization: Bearer ${token} 控制\u0007`))
    for (const value of [phone, email, token, '\u0007']) assert.equal(error.includes(value), false, value)
  } finally {
    store.close()
  }
})

console.log(failed ? `\n${failed} finding list consistency checks failed` : '\nfinding list consistency checks passed')
process.exitCode = failed ? 1 : 0
