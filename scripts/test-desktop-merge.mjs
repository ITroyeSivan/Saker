import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore, registerFinding, updateFinding, getFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveFindingName, saveFindingFormalReview } from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { saveFindingNote } from '../plugins/dsh-redteam-results/lib/finding-notes.js'
import * as desktopMerge from './lib/desktop-merge.mjs'
import { testTempRoot } from './lib/test-temp-root.mjs'

const { inspectDesktopMerge, confirmDesktopMergeConflict } = desktopMerge

let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(testTempRoot(import.meta.url), 'desktop-merge-'))
  const home = path.join(dir, 'home')
  const dbPath = path.join(home, 'redteam-results', 'results.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const store = openStore(dbPath)
  const rootId = 'merge-root'
  startTaskPolicy(store, rootId, { mode: 'regular', target: 'https://merge.example', budget: { workers: 0 } }, 1700000000000)
  const a = registerFinding(store, rootId, 'pentest', { title: '旧库原记录', severity: 'medium', target: 'https://merge.example' })
  const roundId = rootId + ':1700000000000'
  saveFindingNote(store, { sessionId: rootId, roundId, findingId: a.id, body: '旧备注', expectedRevision: 0 })
  store.close()
  const safety = path.join(home, 'backups', 'desktop-pre-restore-test')
  const candidatePath = path.join(safety, 'data', 'redteam-results', 'results.db')
  fs.mkdirSync(path.dirname(candidatePath), { recursive: true })
  fs.copyFileSync(dbPath, candidatePath)
  return { dir, home, dbPath, safety, candidatePath, rootId, a, roundId }
}

function candidate(f) {
  return openStore(f.candidatePath)
}

await test('merge adds new records and append-only presentation rows, is idempotent, and keeps original records', async () => {
  const f = fixture()
  const c = candidate(f)
  const b = registerFinding(c, f.rootId, 'pentest', { title: '候选期新增合法记录', severity: 'high', target: 'https://merge.example' })
  saveFindingName(c, { rootId: f.rootId, findingId: f.a.id, requestId: 'merge-name-backup-0001',
    expectedFindingRevision: getFinding(c, f.rootId, f.a.id).updatedAt,
    name: { entity: '合并学院', system: '迁移系统', location: '备份入口', issueType: '信息泄露漏洞' } })
  saveFindingFormalReview(c, { rootId: f.rootId, findingId: f.a.id, requestId: 'merge-review-backup-0001',
    expectedFindingRevision: getFinding(c, f.rootId, f.a.id).updatedAt, decision: 'confirmed', issueConfirmed: true,
    formalSeverity: 'medium', ratingSystem: '校规甲', ruleVersion: '1', basisNote: '回退前人工结论' }, 'fixture-user')
  saveFindingNote(c, { sessionId: f.rootId, roundId: f.roundId, findingId: b.id, body: '候选期备注', expectedRevision: 0 })
  c.close()
  const plan = inspectDesktopMerge({ home: f.home, safety: f.safety })
  assert.equal(plan.status, 'plan')
  assert.equal(plan.writes, 0)
  assert.equal(plan.conflicts.length, 0)
  assert(plan.plannedInserts >= 3)
  const applied = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(applied.writes, plan.plannedInserts)
  assert.equal(applied.conflicts.length, 0)
  const live = openStore(f.dbPath)
  assert.equal(getFinding(live, f.rootId, f.a.id).title, '旧库原记录')
  assert.equal(getFinding(live, f.rootId, b.id).title, '候选期新增合法记录')
  assert.equal(live.db.prepare('SELECT COUNT(*) AS n FROM findings WHERE session_id=?').get(f.rootId).n, 2)
  assert.equal(live.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_names WHERE session_id=? AND finding_id=?').get(f.rootId, f.a.id).n, 1)
  assert.equal(live.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=?').get(f.rootId, f.a.id).n, 1)
  assert.equal(live.db.prepare('SELECT body FROM saker_finding_notes WHERE session_id=? AND finding_id=?').get(f.rootId, b.id).body, '候选期备注')
  live.close()
  const replay = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(replay.writes, 0)
  assert.equal(replay.status, 'noop')
})

await test('same-key modifications are reported as conflicts and never overwrite the restored row', async () => {
  const f = fixture()
  const c = candidate(f)
  updateFinding(c, f.rootId, 'pentest', f.a.id, { title: '候选期同名冲突修改' })
  const b = registerFinding(c, f.rootId, 'pentest', { title: '无冲突新增', severity: 'low', target: 'https://merge.example' })
  c.close()
  const applied = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(applied.status, 'merged-with-conflicts')
  assert(applied.conflicts.some(item => item.table === 'findings' && item.key.includes(f.a.id)))
  assert(applied.conflicts.every(item => item.resolution === 'manual-required'))
  assert.equal(applied.writes, 2, 'only the conflict-free new finding and its source metadata are inserted')
  const live = openStore(f.dbPath)
  assert.equal(getFinding(live, f.rootId, f.a.id).title, '旧库原记录')
  assert.equal(getFinding(live, f.rootId, b.id).title, '无冲突新增')
  live.close()
})

await test('incompatible newer schema blocks merge without writing', async () => {
  const f = fixture()
  const raw = new DatabaseSync(f.candidatePath)
  raw.exec('ALTER TABLE findings ADD COLUMN future_only TEXT NOT NULL DEFAULT \'\'')
  raw.close()
  const report = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(report.status, 'blocked')
  assert(report.reasons.some(reason => reason.includes('future_only')))
  assert.equal(report.writes, 0)
  const live = openStore(f.dbPath)
  assert.equal(getFinding(live, f.rootId, f.a.id).title, '旧库原记录')
  live.close()
})

await test('merged counters are synchronized so the next synthetic write succeeds after candidate additions', async () => {
  const f = fixture()
  const c = candidate(f)
  const added = registerFinding(c, f.rootId, 'pentest', {
    title: '候选期新增合法记录', severity: 'high', target: 'https://merge.example',
  })
  c.close()
  const applied = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(applied.status, 'merged')
  const live = openStore(f.dbPath)
  try {
    const synthetic = registerFinding(live, f.rootId, 'pentest', {
      title: '合并后继续写入', severity: 'low', target: 'https://merge.example',
    })
    assert(synthetic.id)
    assert.notEqual(synthetic.id, added.id)
    assert.equal(getFinding(live, f.rootId, synthetic.id).title, '合并后继续写入')
  } finally {
    live.close()
  }
  const replay = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(replay.writes, 0)
  assert.equal(replay.status, 'noop')
})

await test('unresolved merge conflicts make the live database read-only', async () => {
  const f = fixture()
  const c = candidate(f)
  updateFinding(c, f.rootId, 'pentest', f.a.id, { title: '候选期冲突版本' })
  registerFinding(c, f.rootId, 'pentest', {
    title: '冲突存在时仍合并的无冲突新增', severity: 'low', target: 'https://merge.example',
  })
  c.close()
  const applied = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(applied.status, 'merged-with-conflicts')
  const live = openStore(f.dbPath)
  try {
    assert.equal(live.readOnly, true, 'openStore must expose read-only mode while conflicts are unresolved')
    assert.equal(live.mergeConflictCount > 0, true)
    assert.throws(
      () => updateFinding(live, f.rootId, 'pentest', f.a.id, { title: '冲突未确认时的覆盖' }),
      /readonly|read-only|只读|冲突/i,
      'write attempts must be rejected while the conflict gate is active',
    )
    assert.equal(getFinding(live, f.rootId, f.a.id).title, '旧库原记录',
      'the rejected write must preserve the live row')
  } finally {
    live.close()
  }
})

await test('manual conflict confirmation preserves the gate until resolved and then releases it', async () => {
  assert.equal(typeof confirmDesktopMergeConflict, 'function',
    'desktop-merge must export a manual conflict confirmation API')
  const f = fixture()
  const c = candidate(f)
  updateFinding(c, f.rootId, 'pentest', f.a.id, { title: '候选期冲突版本' })
  c.close()
  const applied = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(applied.status, 'merged-with-conflicts')
  assert(applied.conflicts.length >= 1)

  const before = openStore(f.dbPath)
  try {
    assert.throws(() => updateFinding(before, f.rootId, 'pentest', f.a.id, { title: '仍应拒绝' }),
      /readonly|read-only|只读|冲突/i)
  } finally {
    before.close()
  }

  const resolution = confirmDesktopMergeConflict({
    home: f.home,
    safety: f.safety,
    table: 'findings',
    key: [f.rootId, f.a.id],
    resolution: 'keep-base',
    actor: 'fixture-user',
    note: '保留恢复后的本地记录，候选版本留在安全快照中',
  })
  assert.equal(resolution.status, 'confirmed')
  assert.equal(resolution.unblocked, true)

  const after = openStore(f.dbPath)
  try {
    assert.equal(after.readOnly, false)
    const updated = updateFinding(after, f.rootId, 'pentest', f.a.id, {
      title: '人工确认后允许继续修改',
    })
    assert.equal(updated.title, '人工确认后允许继续修改')
    assert.equal(getFinding(after, f.rootId, f.a.id).title, '人工确认后允许继续修改')
  } finally {
    after.close()
  }
})

await test('manual candidate resolution restores the candidate row while preserving the pre-merge snapshot', async () => {
  assert.equal(typeof confirmDesktopMergeConflict, 'function')
  const f = fixture()
  const c = candidate(f)
  updateFinding(c, f.rootId, 'pentest', f.a.id, { title: '候选期冲突版本' })
  c.close()
  const applied = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(applied.status, 'merged-with-conflicts')
  assert(applied.baseSnapshot && fs.existsSync(applied.baseSnapshot),
    'conflict-only merges must preserve a pre-merge snapshot before manual resolution')

  const result = confirmDesktopMergeConflict({
    home: f.home,
    safety: f.safety,
    table: 'findings',
    key: [f.rootId, f.a.id],
    resolution: 'accept-candidate',
    actor: 'fixture-user',
    note: '采用回退前快照中的候选版本',
  })
  assert.equal(result.status, 'confirmed')
  assert.equal(result.unblocked, true)
  assert.equal(result.resolution.resolution, 'accept-candidate')
  assert.equal(fs.existsSync(result.resolution.baseSnapshot), true)

  const live = openStore(f.dbPath)
  try {
    assert.equal(live.readOnly, false)
    assert.equal(getFinding(live, f.rootId, f.a.id).title, '候选期冲突版本')
  } finally {
    live.close()
  }
  const replay = inspectDesktopMerge({ home: f.home, safety: f.safety, apply: true })
  assert.equal(replay.writes, 0)
  assert.equal(replay.conflicts.length, 0)
  assert.equal(replay.status, 'noop')
})

console.log(failed ? `\n${failed} desktop merge checks failed` : '\ndesktop merge checks passed')
process.exitCode = failed ? 1 : 0
