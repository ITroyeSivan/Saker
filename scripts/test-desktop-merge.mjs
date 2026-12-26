import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore, registerFinding, updateFinding, getFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveFindingName, saveFindingFormalReview } from '../plugins/dsh-redteam-results/lib/finding-presentation-store.js'
import { saveFindingNote } from '../plugins/dsh-redteam-results/lib/finding-notes.js'
import { inspectDesktopMerge } from './lib/desktop-merge.mjs'
import { testTempRoot } from './lib/test-temp-root.mjs'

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

console.log(failed ? `\n${failed} desktop merge checks failed` : '\ndesktop merge checks passed')
process.exitCode = failed ? 1 : 0
