import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { saveChecks, readChecks } from '../plugins/dsh-redteam-results/lib/checked.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-checked-concurrency-'))
const db = path.join(home, 'results.db')
const store = openStore(db)
let failed = 0

try {
  const sessionId = 'concurrent-round'
  const roundId = sessionId + ':1000'
  startTaskPolicy(store, sessionId, { mode: 'regular', budget: { workers: 0 } }, 1000)
  const row = { assetId: 'a', entryId: 'same-key', endpoint: 'https://example.invalid/',
    methodVersion: 'v1', authContext: 'fixture', requestRevision: 'r1',
    asset: 'example.invalid', check: 'same key', status: 'not-tested', executed: false, evidenceIds: [] }
  saveChecks(store, sessionId, [row], { roundId })
  const initial = readChecks(store, sessionId, { roundId })[0].revision
  const barrier = new SharedArrayBuffer(4)
  const workerPath = new URL('./lib/checked-save-worker.mjs', import.meta.url)
  const run = reason => new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { workerData: { db, sessionId, roundId, barrier,
      expectedRevision: initial, row: { ...row, status: 'blocked', reason } } })
    worker.once('message', resolve)
    worker.once('error', reject)
  })
  const [left, right] = await Promise.all([run('left writer'), run('right writer')])
  const results = [left, right]
  assert.equal(results.filter(item => item.ok).length, 1, JSON.stringify(results))
  assert.equal(results.filter(item => !item.ok && item.code === 'checked-revision-conflict').length, 1, JSON.stringify(results))
  const after = readChecks(store, sessionId, { roundId })[0]
  assert.equal(after.revision, initial + 1)
  const replay = saveChecks(store, sessionId, [{ ...row, status: 'blocked', reason: left.ok ? 'left writer' : 'right writer' }], { roundId })
  assert.equal(replay[0].revision, after.revision)
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM checked_round_revisions WHERE session_id=? AND round_id=?').get(sessionId, roundId).n, 2)
  console.log('ok   two simultaneous writers conflict; replay does not create a new revision')
} catch (error) {
  failed += 1
  console.log('FAIL concurrent checked writers: ' + (error.stack || error))
} finally {
  store.close()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
process.exitCode = failed ? 1 : 0
