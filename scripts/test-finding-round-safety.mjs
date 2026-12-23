import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { openStore, registerFinding, updateFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy, updateTaskProgress, archiveTaskRound } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { workbenchQuery, workbenchCommand } from '../plugins/dsh-redteam-results/lib/workbench.js'
import { saveFindingName, saveFindingFormalReview } from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { saveFindingNote } from '../plugins/dsh-redteam-results/lib/finding-notes.js'
import { testTempRoot } from './lib/test-temp-root.mjs'

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

const directory = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'finding-round-safety-'))
const dbFile = path.join(directory, 'redteam-results', 'results.db')
let store = null
let reopened = null

try {
  await test('T12 purging one round preserves the shared finding and its retained name, review and note across reopen', async () => {
    store = openStore(dbFile)
    const rootId = 't12-root'
    const t1 = 1700000000000
    const t2 = 1700000010000
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://fixture.example', question: '第一轮',
      budget: { workers: 0 },
    }, t1)
    const first = registerFinding(store, rootId, 'pentest', {
      title: '第一轮原题', severity: 'medium', target: 'https://fixture.example',
      description: '第一轮依据',
    })
    const round1 = rootId + ':' + t1
    const round2 = rootId + ':' + t2
    saveFindingName(store, {
      rootId, findingId: first.id, roundId: round1, requestId: 't12-name-round-0001',
      expectedFindingRevision: first.updatedAt, expectedNameRevision: 0,
      name: { entity: '第一轮单位', system: '第一轮系统', location: '第一轮位置', issueType: '第一轮问题' },
    })
    saveFindingFormalReview(store, {
      rootId, findingId: first.id, roundId: round1, requestId: 't12-review-round-0001',
      expectedFindingRevision: first.updatedAt, expectedHeadSeq: 0,
      decision: 'confirmed', issueConfirmed: true, formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '1',
      basisNote: '第一轮人工复核',
    })
    store.db.prepare('UPDATE saker_finding_names SET created_at=? WHERE session_id=? AND finding_id=? AND round_id=?')
      .run(new Date(t1 + 100).toISOString(), rootId, first.id, round1)
    store.db.prepare('UPDATE saker_finding_formal_reviews SET created_at=? WHERE session_id=? AND finding_id=? AND round_id=?')
      .run(new Date(t1 + 200).toISOString(), rootId, first.id, round1)
    saveFindingNote(store, { sessionId: rootId, roundId: round1, findingId: first.id,
      body: '第一轮备注', expectedRevision: 0 })
    updateTaskProgress(store, rootId, { cancelled: true })
    archiveTaskRound(store, rootId, 'desktop-user', t1 + 1000)
    startTaskPolicy(store, rootId, {
      mode: 'regular', target: 'https://fixture.example', question: '第二轮',
      budget: { workers: 0 },
    }, t2)
    const second = updateFinding(store, rootId, 'pentest', first.id, {
      title: '第二轮原题', severity: 'high', description: '第二轮新增依据',
    })
    saveFindingName(store, {
      rootId, findingId: first.id, roundId: round2, requestId: 't12-name-round-0002',
      expectedFindingRevision: second.updatedAt, expectedNameRevision: 1,
      name: { entity: '第二轮单位', system: '第二轮系统', location: '第二轮位置', issueType: '第二轮问题' },
    })
    saveFindingFormalReview(store, {
      rootId, findingId: first.id, roundId: round2, requestId: 't12-review-round-0002',
      expectedFindingRevision: second.updatedAt, expectedHeadSeq: 1,
      decision: 'confirmed', issueConfirmed: true, formalSeverity: 'high', ratingSystem: '校规甲', ruleVersion: '1',
      basisNote: '第二轮人工复核',
    })
    saveFindingNote(store, { sessionId: rootId, roundId: round2, findingId: first.id,
      body: '第二轮保留备注', expectedRevision: 0 })

    const mapped = store.db.prepare(`SELECT started_at,object_version FROM saker_round_objects
      WHERE root_id=? AND object_kind='finding' AND object_id=? ORDER BY started_at`).all(rootId, first.id)
    assert.deepEqual(mapped.map(row => Number(row.started_at)), [t1, t2],
      'the same finding id is recorded in both historical rounds')
    assert.equal(mapped[0].object_version !== mapped[1].object_version, true)
    const oldRound = workbenchQuery({}, store, {
      kind: 'findings.list', context: { rootId, roundId: round1 }, filter: {}, page: { limit: 50 },
    })
    assert.equal(oldRound.data.length, 1)
    assert.equal(oldRound.data[0].reviewState, 'confirmed',
      'the archived round keeps its own basis instead of comparing it with the newer round text')
    assert.equal(oldRound.data[0].finalSeverity, 'medium')
    assert.equal(oldRound.data[0].presentation.displayTitle, '第一轮单位-第一轮系统-第一轮位置处存在第一轮问题漏洞')
    const oldDetail = workbenchQuery({}, store, {
      kind: 'findings.detail', context: { rootId, roundId: round1, findingId: first.id },
    })
    assert.equal(oldDetail.data.reviewState, 'confirmed')
    assert.equal(oldDetail.data.finalSeverity, 'medium')

    const preview = workbenchQuery({}, store, {
      kind: 'manage.preview', context: { action: 'purge', rounds: [round1] },
    })
    assert.equal(preview.data.impact.rounds, 1)
    await workbenchCommand({}, store, {
      kind: 'round.manage', commandId: 'cmd-t12-purge-round1', context: {},
      payload: { previewId: preview.data.previewId, revision: preview.data.revision },
    })

    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE session_id=?').get(rootId).n, 1,
      'shared finding is not deleted by purging the older round')
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM saker_round_objects
      WHERE root_id=? AND started_at=?`).get(rootId, t1).n, 0)
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM saker_round_objects
      WHERE root_id=? AND started_at=?`).get(rootId, t2).n > 0, true)
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM saker_finding_names
      WHERE session_id=? AND finding_id=? AND round_id=?`).get(rootId, first.id, round2).n, 1)
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM saker_finding_formal_reviews
      WHERE session_id=? AND finding_id=? AND round_id=?`).get(rootId, first.id, round2).n, 1)
    assert.equal(store.db.prepare(`SELECT COUNT(*) AS n FROM saker_finding_notes
      WHERE session_id=? AND finding_id=? AND round_id=?`).get(rootId, first.id, round2).n, 1)

    store.close()
    store = null
    reopened = openStore(dbFile)
    const list = workbenchQuery({}, reopened, {
      kind: 'findings.list', context: { rootId }, filter: {}, page: { limit: 50 },
    })
    assert.equal(list.page.total, 1, 'current deduplication remains one record after reopen')
    assert.equal(list.data[0].findingId, first.id)
    assert.equal(list.data[0].presentation.displayTitle, '第二轮单位-第二轮系统-第二轮位置处存在第二轮问题漏洞')
    assert.equal(list.data[0].finalSeverity, 'high')
    const detail = workbenchQuery({}, reopened, {
      kind: 'findings.detail', context: { rootId, findingId: first.id },
    })
    assert.equal(detail.data.presentation.displayTitle, '第二轮单位-第二轮系统-第二轮位置处存在第二轮问题漏洞')
    assert.equal(detail.data.finalSeverity, 'high')
    assert.equal(detail.data.formalReview.basisNote, '第二轮人工复核')
    assert.equal(detail.data.note.body, '第二轮保留备注')
    const historical = workbenchQuery({}, reopened, {
      kind: 'findings.list', context: { rootId, roundId: round2 }, filter: {}, page: { limit: 50 },
    })
    assert.equal(historical.page.total, 1)
    assert.equal(historical.data[0].reviewState, 'confirmed')
  })

  await test('T12 legacy read preview never writes metadata and repeated preview leaves original rows unchanged', async () => {
    const legacyStore = openStore(':memory:')
    try {
    const rootId = 'legacy-root'
    startTaskPolicy(legacyStore, rootId, {
      mode: 'regular', target: 'https://legacy.example', question: '旧数据',
      budget: { workers: 0 },
    }, 1700000100000)
    const legacy = registerFinding(legacyStore, rootId, 'pentest', {
      title: '旧记录原题', severity: 'medium', target: 'https://legacy.example', description: '原始依据',
    })
    legacyStore.db.prepare('DELETE FROM saker_finding_meta WHERE session_id=? AND finding_id=?').run(rootId, legacy.id)
    const beforeFinding = legacyStore.db.prepare('SELECT * FROM findings WHERE session_id=? AND id=?').get(rootId, legacy.id)
    const beforeCounts = {
      meta: legacyStore.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_meta WHERE session_id=?').get(rootId).n,
      names: legacyStore.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_names WHERE session_id=?').get(rootId).n,
      reviews: legacyStore.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_formal_reviews WHERE session_id=?').get(rootId).n,
    }
    for (let index = 0; index < 2; index += 1) {
      const list = workbenchQuery({}, legacyStore, {
        kind: 'findings.list', context: { rootId }, filter: {}, page: { limit: 50 },
      })
      assert.equal(list.page.total, 0, 'missing source metadata must not be promoted to formal')
      const all = workbenchQuery({}, legacyStore, {
        kind: 'findings.list', context: { rootId }, filter: { source: 'all' }, page: { limit: 50 },
      })
      assert.equal(all.page.total, 1)
      assert.equal(all.data[0].sourceKind, 'unverified')
      assert.equal(all.data[0].reviewState, 'review')
      assert.equal(all.data[0].finalSeverity, null)
      assert.equal(all.summary.unverified, 1)
      const dashboard = workbenchQuery({}, legacyStore, {
        kind: 'dashboard.summary', context: { timezone: 'UTC', rootId },
      })
      assert.equal(dashboard.data.findingSeverities.total, 0)
    }
    const afterFinding = legacyStore.db.prepare('SELECT * FROM findings WHERE session_id=? AND id=?').get(rootId, legacy.id)
    assert.deepEqual(afterFinding, beforeFinding)
    assert.deepEqual({
      meta: legacyStore.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_meta WHERE session_id=?').get(rootId).n,
      names: legacyStore.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_names WHERE session_id=?').get(rootId).n,
      reviews: legacyStore.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_formal_reviews WHERE session_id=?').get(rootId).n,
    }, beforeCounts)
    } finally { legacyStore.close() }
  })
} finally {
  try { store?.close() } catch { /* already closed */ }
  try { reopened?.close() } catch { /* already closed */ }
  fs.rmSync(directory, { recursive: true, force: true })
}

console.log(failed ? `\n${failed} finding round safety checks failed` : '\nfinding round safety checks passed')
process.exitCode = failed ? 1 : 0
