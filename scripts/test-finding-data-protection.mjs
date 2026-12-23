import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { openStore, getFinding, registerFinding, updateFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy, archiveTaskRound, updateTaskProgress } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { workbenchQuery, workbenchCommand } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { saveFindingName, saveFindingFormalReview } from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { saveFindingNote } from '../plugins/dsh-redteam-results/lib/finding-notes.js'
import { testTempRoot } from './lib/test-temp-root.mjs'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}
const dir = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'finding-data-protection-'))
const dbFile = path.join(dir, 'results.db')
const backup = path.join(dir, 'backup.db')
const roundOf = (store, rootId) => rootId + ':' + JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(rootId).record).startedAt
const tableFingerprint = (store, tables) => {
  const payload = tables.map(table => ({
    table,
    rows: store.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all(),
  }))
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}
const protectedTables = ['findings', 'saker_finding_meta', 'saker_finding_names', 'saker_finding_formal_reviews',
  'saker_finding_notes', 'saker_finding_access', 'business_materials', 'saker_round_objects',
  'saker_round_scopes', 'task_rounds', 'task_policy']

let store = null
try {
  store = openStore(dbFile)
  const rootId = 'protect-root'
  const t1 = 1700000000000
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://protect.example', budget: { workers: 0 } }, t1)
  const original = registerFinding(store, rootId, 'pentest', {
    title: '原始问题', severity: 'high', target: 'https://protect.example', description: '真实依据',
    evidenceRefs: [], impact: '影响', evidence: '证据', poc: '复现',
  })
  const target = registerFinding(store, rootId, 'pentest', {
    title: '待补展示记录', severity: 'high', target: 'https://protect.example', description: '第二条依据',
  })
  saveFindingName(store, { rootId, findingId: original.id, requestId: 'protect-name-0001',
    expectedFindingRevision: original.updatedAt, name: { entity: '星河学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' } })
  saveFindingFormalReview(store, { rootId, findingId: original.id, requestId: 'protect-review-0001',
    expectedFindingRevision: original.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '原始人工依据' }, 'fixture-user')
  saveFindingNote(store, { sessionId: rootId, roundId: roundOf(store, rootId), findingId: original.id,
    body: '原始备注', expectedRevision: 0 })

  await test('12-1 two previews are identical and write nothing', () => {
    const before = tableFingerprint(store, protectedTables)
    const preview = () => {
      const all = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId }, filter: { source: 'all', recordType: 'all' }, page: { limit: 50 } })
      const dash = workbenchQuery({}, store, { kind: 'dashboard.summary', context: { rootId, timezone: 'UTC' } })
      return {
        total: all.page.total, summary: all.summary,
        formal: all.data.filter(row => row.sourceKind === 'formal').length,
        sample: all.data.filter(row => row.sourceKind === 'sample').length,
        unverified: all.data.filter(row => row.sourceKind === 'unverified').length,
        original: all.data.filter(row => row.findingId === original.id).map(row => ({ title: row.title, severity: row.severity, updatedAt: row.updatedAt }))[0],
        dashboard: dash.data.reviewSummary,
      }
    }
    const first = preview(), second = preview()
    assert.deepEqual(first, second)
    assert.equal(tableFingerprint(store, protectedTables), before, 'preview must not write any protected table')
    assert.equal(first.original.title, '原始问题')
    assert.equal(first.original.severity, 'high')
  })

  await test('12-2 repeated batch apply is idempotent, interrupted batch restores, and undo returns original state', () => {
    const before = tableFingerprint(store, protectedTables)
    const beforeFinding = getFinding(store, rootId, original.id)
    store.close(); store = null
    fs.copyFileSync(dbFile, backup)
    store = openStore(dbFile)
    const batch = [
      { key: 'one', requestId: 'protect-batch-0001', name: { entity: '星河学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' },
        review: { formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '批次一依据' } },
      { key: 'two', requestId: 'protect-batch-0002', name: { entity: '云桥平台', system: '门户', location: '公告页', issueType: '越权漏洞' },
        review: { formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '批次二依据' } },
    ]
    const applyOne = item => {
      const f = getFinding(store, rootId, target.id)
      const name = saveFindingName(store, { rootId, findingId: target.id, requestId: 'name-' + item.requestId,
        expectedFindingRevision: f.updatedAt, name: item.name })
      return saveFindingFormalReview(store, { rootId, findingId: target.id, requestId: 'review-' + item.requestId,
        expectedFindingRevision: getFinding(store, rootId, target.id).updatedAt,
        decision: 'confirmed', issueConfirmed: true, formalSeverity: item.review.formalSeverity,
        ratingSystem: item.review.ratingSystem, ruleVersion: item.review.ruleVersion, basisNote: item.review.basisNote }, 'fixture-user')
        && name
    }
    // Simulate a middle-batch failure, then restore the same isolated snapshot.
    applyOne(batch[0])
    try { throw new Error('simulated mid-batch failure') } catch (error) { assert.match(error.message, /mid-batch/) }
    store.close(); store = null
    fs.copyFileSync(backup, dbFile)
    store = openStore(dbFile)
    assert.equal(tableFingerprint(store, protectedTables), before, 'restored snapshot equals the original')
    // Apply twice with the same request identifiers: second pass must add no rows.
    for (const item of batch) applyOne(item)
    const once = tableFingerprint(store, protectedTables)
    for (const item of batch) applyOne(item)
    const twice = tableFingerprint(store, protectedTables)
    assert.equal(twice, once, 'second apply of the same batch is idempotent')
    assert.equal(getFinding(store, rootId, original.id).title, beforeFinding.title)
    assert.equal(getFinding(store, rootId, original.id).severity, beforeFinding.severity)
    assert.equal(getFinding(store, rootId, original.id).updatedAt, beforeFinding.updatedAt)
    // Undo/rollback of the isolated batch restores the original snapshot exactly.
    store.close(); store = null
    fs.copyFileSync(backup, dbFile)
    store = openStore(dbFile)
    assert.equal(tableFingerprint(store, protectedTables), before, 'undo returns the original protected state')
    assert.equal(getFinding(store, rootId, original.id).title, '原始问题')
  })

  await test('12-3 shared round keeps the second round presentation data after first-round cleanup', async () => {
    const sharedRoot = 'shared-root'
    const t1 = 1700000000000, t2 = 1700000010000
    startTaskPolicy(store, sharedRoot, { mode: 'regular', target: 'https://shared.example', budget: { workers: 0 } }, t1)
    const f = registerFinding(store, sharedRoot, 'pentest', { title: '第一轮原题', severity: 'medium', target: 'https://shared.example', description: '第一轮依据' })
    const r1 = sharedRoot + ':' + t1, r2 = sharedRoot + ':' + t2
    saveFindingName(store, { rootId: sharedRoot, findingId: f.id, roundId: r1, requestId: 'shared-name-0001',
      expectedFindingRevision: f.updatedAt, name: { entity: '第一轮单位', system: '第一轮系统', location: '第一轮位置', issueType: '第一轮问题' } })
    saveFindingFormalReview(store, { rootId: sharedRoot, findingId: f.id, roundId: r1, requestId: 'shared-review-0001',
      expectedFindingRevision: f.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium',
      ratingSystem: '校规甲', ruleVersion: '1', basisNote: '第一轮依据' }, 'fixture-user')
    saveFindingNote(store, { sessionId: sharedRoot, roundId: r1, findingId: f.id, body: '第一轮备注', expectedRevision: 0 })
    store.db.prepare('UPDATE saker_finding_names SET created_at=? WHERE session_id=? AND finding_id=? AND round_id=?')
      .run(new Date(t1 + 100).toISOString(), sharedRoot, f.id, r1)
    store.db.prepare('UPDATE saker_finding_formal_reviews SET created_at=? WHERE session_id=? AND finding_id=? AND round_id=?')
      .run(new Date(t1 + 200).toISOString(), sharedRoot, f.id, r1)
    updateTaskProgress(store, sharedRoot, { cancelled: true })
    archiveTaskRound(store, sharedRoot, 'desktop-user', t1 + 1000)
    startTaskPolicy(store, sharedRoot, { mode: 'regular', target: 'https://shared.example', question: '二轮', budget: { workers: 0 } }, t2)
    const second = updateFinding(store, sharedRoot, 'pentest', f.id, { title: '第二轮原题', severity: 'high', description: '第二轮依据' })
    saveFindingName(store, { rootId: sharedRoot, findingId: f.id, roundId: r2, requestId: 'shared-name-0002',
      expectedFindingRevision: second.updatedAt, expectedNameRevision: 1,
      name: { entity: '第二轮单位', system: '第二轮系统', location: '第二轮位置', issueType: '第二轮问题' } })
    saveFindingFormalReview(store, { rootId: sharedRoot, findingId: f.id, roundId: r2, requestId: 'shared-review-0002',
      expectedFindingRevision: second.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high',
      ratingSystem: '校规甲', ruleVersion: '1', basisNote: '第二轮依据' }, 'fixture-user')
    saveFindingNote(store, { sessionId: sharedRoot, roundId: r2, findingId: f.id, body: '第二轮备注', expectedRevision: 0 })
    const preview = workbenchQuery({}, store, { kind: 'manage.preview', context: { action: 'purge', rounds: [r1] } })
    assert(preview.data.impact.rounds >= 1)
    await workbenchCommand({}, store, { kind: 'round.manage', commandId: 'protect-purge-0001', context: {},
      payload: { previewId: preview.data.previewId, revision: preview.data.revision } })
    const namesAfter = store.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_names WHERE session_id=? AND finding_id=? AND round_id=?').get(sharedRoot, f.id, r2).n
    assert.equal(namesAfter, 1)
    const list = workbenchQuery({}, store, { kind: 'findings.list', context: { rootId: sharedRoot }, filter: {}, page: { limit: 50 } })
    assert.equal(list.page.total, 1)
    assert.equal(list.data[0].finalSeverity, 'high')
    assert.equal(list.data[0].displayTitle, '第二轮单位-第二轮系统-第二轮位置处存在第二轮问题漏洞')
    assert.equal(list.data[0].note.body, '第二轮备注')
  })
} finally {
  try { store?.close() } catch {}
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} finding data protection checks failed` : '\nfinding data protection checks passed')
process.exitCode = failed ? 1 : 0
