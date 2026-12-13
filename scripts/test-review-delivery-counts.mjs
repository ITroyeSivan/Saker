import './test-stub-register.mjs'
import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { openStore, registerFinding, updateFinding } from '../plugins/dsh-redteam-results/lib/store.js'
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js'
import { workbenchQuery } from '../plugins/dsh-redteam-results/lib/workbench.js'

const store = openStore(join(process.env.DSH_HOME, 'redteam-results', 'results.db'))
let failed = 0
try {
  startTaskPolicy(store, 'review', { mode: 'regular', question: 'review counts', budget: { workers: 0 } }, 1000)
  const ids = []
  for (let i = 1; i <= 8; i += 1) {
    const row = registerFinding(store, 'review', 'pentest', {
      title: 'missing evidence ' + i, severity: 'high', target: 'https://example.invalid', evidenceRefs: [],
    })
    ids.push(row.id)
  }
  const withRef = registerFinding(store, 'review', 'pentest', {
    title: 'saved material', severity: 'high', target: 'https://example.invalid',
    evidenceRefs: [{ kind: 'file', id: 'material-good' }],
  })
  ids.push(withRef.id)
  for (let i = 1; i <= 15; i += 1) {
    const row = registerFinding(store, 'review', 'pentest', {
      title: 'medium without evidence ' + i, severity: 'medium', target: 'https://example.invalid', evidenceRefs: [],
    })
    ids.push(row.id)
  }
  for (let i = 1; i <= 19; i += 1) {
    const row = registerFinding(store, 'review', 'pentest', {
      title: 'low without evidence ' + i, severity: 'low', target: 'https://example.invalid', evidenceRefs: [],
    })
    ids.push(row.id)
  }
  store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
    .run('review', 'material-good', 'https://example.invalid/source', 'digest', JSON.stringify({ id: 'material-good', name: 'fixture' }))
  for (const id of ids) updateFinding(store, 'review', 'pentest', id, {
    status: 'verified', secondRating: 'high', secondRatingNote: '合成复核记录',
  })
  registerFinding(store, 'review', 'pentest', {
    title: 'pending unresolved reference', severity: 'medium', target: 'https://example.invalid',
    evidenceRefs: [{ kind: 'file', id: 'missing-material' }],
  })

  const dashboard = workbenchQuery({}, store, { kind: 'dashboard.summary' }).data
  assert.equal(dashboard.verifiedRecords, 43)
  assert.equal(dashboard.missingReferences, 42)
  assert.equal(dashboard.deliverable, 0)
  assert.equal(dashboard.verified, 43)
  assert.equal(dashboard.pending, 1)

  const rows = workbenchQuery({}, store, {
    kind: 'findings.list', context: { rootId: 'review' },
    filter: { verification: 'verified' }, page: { limit: 100 },
  }).data
  assert.equal(rows.length, 43)
  assert.equal(rows.filter(row => row.referenceState === 'missing').length, 42)
  assert.equal(rows.filter(row => row.referenceState === 'available').length, 1)
  assert(rows.every(row => row.delivery && row.delivery.ready === false))
  assert(rows.every(row => row.userReview === null))

  const missing = workbenchQuery({}, store, {
    kind: 'findings.list', context: { rootId: 'review' }, filter: { evidence: 'missing' }, page: { limit: 100 },
  }).data
  assert.equal(missing.length, 43)
  const verifiedMissing = workbenchQuery({}, store, {
    kind: 'findings.list', context: { rootId: 'review' },
    filter: { verification: 'verified', evidence: 'missing' }, page: { limit: 100 },
  }).data
  assert.equal(verifiedMissing.length, 42)
  const high = workbenchQuery({}, store, {
    kind: 'findings.list', context: { rootId: 'review' }, filter: { severity: 'high' }, page: { limit: 100 },
  }).data
  assert.equal(high.length, 9)
  const highMissing = workbenchQuery({}, store, {
    kind: 'findings.list', context: { rootId: 'review' },
    filter: { severity: 'high', evidence: 'missing' }, page: { limit: 100 },
  }).data
  assert.equal(highMissing.length, 8)
  const incomplete = workbenchQuery({}, store, {
    kind: 'findings.list', context: { rootId: 'review' }, filter: { delivery: 'incomplete' }, page: { limit: 100 },
  }).data
  assert.equal(incomplete.length, 44)
  console.log('review delivery counts passed')
} catch (error) {
  failed += 1
  console.log('FAIL review delivery counts: ' + (error.stack || error))
} finally {
  store.close()
}
process.exitCode = failed ? 1 : 0
