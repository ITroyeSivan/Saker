import assert from 'node:assert/strict'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'

const asset = await dispatch({}, null, 'catalog.evaluate', {
  moduleId: 'asset-discovery',
  input: {
    orgId: 'demo', environment: 'prod', snapshotAt: '2026-12-14T09:00:00Z',
    deployments: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1 },
      { resourceId: 'R2', ownerId: '乙', sourceRow: 2 },
    ],
    registry: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1, validFrom: '2026-01-01T00:00:00Z' },
    ],
  },
})
assert.equal(asset.ok, true)
assert.equal(asset.result.summary.matched, 1)
assert.equal(asset.result.summary.missing_registry, 1)

const chain = await dispatch({}, null, 'catalog.evaluate', {
  moduleId: 'patch-review-chain',
  input: {
    fingerprint: { packageName: 'demo-lib', ecosystem: 'npm', declaredRange: '^2', lockedVersion: '2.1.0', artifactVersion: '2.1.0', loadedVersion: '2.1.0' },
    change: { fixCommit: 'C', buildCommit: 'B', ancestry: 'ancestor', reverted: false },
    reproduction: { oldResult: 'fail', newResult: 'pass', environmentMatch: true },
    evidence: { originalDigest: 'a', currentDigest: 'a', references: [{ id: 'req-1', exists: true }] },
  },
})
assert.equal(chain.ok, true)
assert.equal(chain.result.verdict, 'complete')
assert.deepEqual(chain.result.missing, [])

await assert.rejects(dispatch({}, null, 'catalog.evaluate', { moduleId: 'not-a-module', input: {} }),
  error => error.code === 'MISSING_PREREQUISITE')

console.log('ok   catalog.evaluate endpoint passed')
