import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { openStore, getFinding, registerFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveFindingName, saveFindingFormalReview, readFindingPresentationMeta } from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { saveFindingNote } from '../plugins/dsh-redteam-results/lib/finding-notes.js'
import {
  previewFindingPresentationBatch, applyFindingPresentationBatch, recoverFindingPresentationBatch,
  undoFindingPresentationBatch, resolveFindingPresentationBatchConflict, readFindingPresentationBatch,
} from '../plugins/dsh-redteam-results/lib/finding-batch.js'
import { workbenchQuery } from '../plugins/dsh-redteam-results/lib/workbench.js'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function fixture() {
  const store = openStore(':memory:')
  const rootId = 'batch-root'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://batch.example', budget: { workers: 0 } })
  const a = registerFinding(store, rootId, 'pentest', {
    title: 'A 原始题', severity: 'high', target: 'https://batch.example', description: 'A 原始依据',
    evidenceRefs: [{ kind: 'asset', id: 'asset-a' }],
  })
  const b = registerFinding(store, rootId, 'pentest', {
    title: 'B 原始题', severity: 'medium', target: 'https://batch.example', description: 'B 原始依据',
  })
  return { store, rootId, a, b }
}

function items(rootId, a, b) {
  return [
    { itemKey: 'a', sessionId: rootId, findingId: a.id,
      name: { entity: '星河学院', system: '教务系统', location: '导出', issueType: '信息泄露漏洞' },
      review: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '批次依据 A' } },
    { itemKey: 'b', sessionId: rootId, findingId: b.id,
      name: { entity: '云桥学院', system: '门户系统', location: '公告', issueType: '越权访问漏洞' },
      review: { decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '批次依据 B' } },
  ]
}

function projection(store, rootId, id) {
  const detail = workbenchQuery({}, store, { kind: 'findings.detail', context: { rootId, findingId: id } }).data
  return {
    displayTitle: detail.displayTitle,
    reviewState: detail.reviewState,
    finalSeverity: detail.finalSeverity,
    ruleVersion: detail.presentation.ruleVersion,
    nameSeq: readFindingPresentationMeta(store, rootId, id).nameLatest?.nameSeq || 0,
    reviewSeq: readFindingPresentationMeta(store, rootId, id).formalLatest?.reviewSeq || 0,
  }
}

await test('batch preview is stable and writes nothing', async () => {
  const f = fixture()
  const before = sha({ a: projection(f.store, f.rootId, f.a.id), b: projection(f.store, f.rootId, f.b.id) })
  const first = previewFindingPresentationBatch(f.store, { batchId: 'batch-preview-0001', items: items(f.rootId, f.a, f.b) })
  const second = previewFindingPresentationBatch(f.store, { batchId: 'batch-preview-0001', items: items(f.rootId, f.a, f.b) })
  assert.equal(first.ready, true)
  assert.equal(first.fingerprint, second.fingerprint)
  assert.equal(first.writes, 0)
  assert.equal(sha({ a: projection(f.store, f.rootId, f.a.id), b: projection(f.store, f.rootId, f.b.id) }), before)
  assert.equal(readFindingPresentationBatch(f.store, 'batch-preview-0001'), null)
})

await test('failed mid-batch is recovered by the same batch, reapply is idempotent, undo preserves independent work', async () => {
  const f = fixture()
  const beforeA = getFinding(f.store, f.rootId, f.a.id)
  const beforeB = getFinding(f.store, f.rootId, f.b.id)
  const batchId = 'batch-recovery-0001'
  const payload = items(f.rootId, f.a, f.b)
  const preview = previewFindingPresentationBatch(f.store, { batchId, items: payload })
  assert.throws(() => applyFindingPresentationBatch(f.store, {
    batchId, items: payload, expectedFingerprint: preview.fingerprint, stopAfter: 1,
  }), error => error.code === 'BATCH_INJECTED_FAILURE')
  assert.equal(readFindingPresentationBatch(f.store, batchId).status, 'partial')
  assert.equal(projection(f.store, f.rootId, f.a.id).finalSeverity, 'high')
  assert.equal(projection(f.store, f.rootId, f.b.id).finalSeverity, null)
  const recovered = recoverFindingPresentationBatch(f.store, { batchId })
  assert.equal(recovered.status, 'recovered')
  assert.equal(projection(f.store, f.rootId, f.a.id).nameSeq, 0)
  assert.equal(projection(f.store, f.rootId, f.a.id).reviewSeq, 0)
  const applied = applyFindingPresentationBatch(f.store, { batchId, items: payload })
  assert.equal(applied.status, 'applied')
  assert.equal(applied.idempotent, false)
  assert.equal(projection(f.store, f.rootId, f.a.id).finalSeverity, 'high')
  assert.equal(projection(f.store, f.rootId, f.b.id).finalSeverity, 'medium')
  const counts = () => ({
    names: f.store.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_names WHERE session_id=?').get(f.rootId).n,
    reviews: f.store.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_formal_reviews WHERE session_id=?').get(f.rootId).n,
  })
  const once = counts()
  const replay = applyFindingPresentationBatch(f.store, { batchId, items: payload })
  assert.equal(replay.idempotent, true)
  assert.deepEqual(counts(), once)
  // Concurrent legitimate work outside the batch: new record, note, independent correction.
  const c = registerFinding(f.store, f.rootId, 'pentest', { title: 'C 合法新增', severity: 'low', target: 'https://batch.example' })
  saveFindingNote(f.store, { sessionId: f.rootId, roundId: f.rootId + ':' + JSON.parse(f.store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(f.rootId).record).startedAt,
    findingId: c.id, body: '批次外合法备注', expectedRevision: 0 })
  const cCurrent = getFinding(f.store, f.rootId, c.id)
  saveFindingFormalReview(f.store, { rootId: f.rootId, findingId: c.id, requestId: 'batch-independent-review-0001',
    expectedFindingRevision: cCurrent.updatedAt, decision: 'confirmed', issueConfirmed: true, formalSeverity: 'low',
    ratingSystem: '校规甲', ruleVersion: '1', basisNote: '独立更正' }, 'fixture-user')
  const undone = undoFindingPresentationBatch(f.store, { batchId })
  assert.equal(undone.status, 'undone')
  assert.equal(projection(f.store, f.rootId, f.a.id).nameSeq, 0)
  assert.equal(projection(f.store, f.rootId, f.a.id).reviewSeq, 0)
  assert.equal(projection(f.store, f.rootId, f.a.id).finalSeverity, null)
  assert.equal(projection(f.store, f.rootId, f.b.id).nameSeq, 0)
  assert.equal(getFinding(f.store, f.rootId, f.a.id).title, beforeA.title)
  assert.equal(getFinding(f.store, f.rootId, f.a.id).severity, beforeA.severity)
  assert.equal(getFinding(f.store, f.rootId, f.a.id).updatedAt, beforeA.updatedAt)
  assert.equal(getFinding(f.store, f.rootId, f.b.id).title, beforeB.title)
  assert.equal(getFinding(f.store, f.rootId, c.id).title, 'C 合法新增')
  const cView = projection(f.store, f.rootId, c.id)
  assert.equal(cView.finalSeverity, 'low')
  assert.equal(workbenchQuery({}, f.store, { kind: 'findings.detail', context: { rootId: f.rootId, findingId: c.id } }).data.note.body, '批次外合法备注')
  const audit = readFindingPresentationBatch(f.store, batchId)
  assert.equal(audit.status, 'undone')
  assert.equal(audit.attempt, 2)
  assert(audit.items.length === 2)
  assert(undone.idempotent === false)
  const again = undoFindingPresentationBatch(f.store, { batchId })
  assert.equal(again.idempotent, true)
})

await test('a later edit to the same field becomes an explicit conflict and is never overwritten', async () => {
  const f = fixture()
  const batchId = 'batch-conflict-0001'
  const onlyA = [items(f.rootId, f.a, f.b)[0]]
  const preview = previewFindingPresentationBatch(f.store, { batchId, items: onlyA })
  applyFindingPresentationBatch(f.store, { batchId, items: onlyA, expectedFingerprint: preview.fingerprint })
  const seq = projection(f.store, f.rootId, f.a.id).nameSeq
  const current = getFinding(f.store, f.rootId, f.a.id)
  saveFindingName(f.store, { rootId: f.rootId, findingId: f.a.id, requestId: 'batch-later-name-0001',
    expectedFindingRevision: current.updatedAt, expectedNameRevision: seq,
    name: { entity: '后续学院', system: '后续系统', location: '后续位置', issueType: '后续越权' } })
  const undone = undoFindingPresentationBatch(f.store, { batchId })
  assert.equal(undone.status, 'conflict')
  assert.equal(undone.conflicts.length, 1)
  assert.equal(projection(f.store, f.rootId, f.a.id).displayTitle, '后续学院-后续系统-后续位置处疑似存在后续越权问题')
  const resolved = resolveFindingPresentationBatchConflict(f.store, { batchId, itemKey: 'a', resolution: 'keep-later' })
  assert.equal(resolved.status, 'undone')
  assert.equal(projection(f.store, f.rootId, f.a.id).displayTitle, '后续学院-后续系统-后续位置处疑似存在后续越权问题')
  assert.equal(readFindingPresentationBatch(f.store, batchId).status, 'undone')
  assert.throws(() => resolveFindingPresentationBatchConflict(f.store, { batchId, itemKey: 'a', resolution: 'restore-before' }),
    error => ['BATCH_NOT_FOUND', 'BATCH_CONFLICT'].includes(error.code) || error.code === 'BATCH_CONFLICT')
})

console.log(failed ? `\n${failed} finding presentation batch checks failed` : '\nfinding presentation batch checks passed')
process.exitCode = failed ? 1 : 0
