import assert from 'node:assert/strict'
import { evaluateAssetDiscovery } from '../plugins/dsh-redteam-results/lib/catalog-evaluator.js'

let failed = 0
function test(name, fn) {
  try {
    fn()
    console.log('ok   ' + name)
  } catch (error) {
    failed += 1
    console.log('FAIL ' + name + ': ' + (error.stack || error.message))
  }
}

const base = {
  orgId: 'demo',
  environment: 'prod',
  snapshotAt: '2026-12-14T09:00:00Z',
  deploymentComplete: true,
  registryComplete: true,
}

test('U02-A matched R1 and missing R2 when both ledgers are complete', () => {
  const result = evaluateAssetDiscovery({
    ...base,
    deployments: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1 },
      { resourceId: 'R2', ownerId: '乙', sourceRow: 2 },
    ],
    registry: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1, validFrom: '2026-01-01T00:00:00Z' },
    ],
  })
  assert.deepEqual(result.summary, {
    matched: 1, missing_registry: 1, registry_review: 0, conflict: 0,
    unresolved: 0, duplicate: 0, historical: 0,
  })
  assert.equal(result.rows.find(row => row.resourceId === 'R1').status, 'matched')
  assert.equal(result.rows.find(row => row.resourceId === 'R2').status, 'missing_registry')
})

test('U02-B incomplete registry turns missing R2 into unresolved instead of a definite gap', () => {
  const result = evaluateAssetDiscovery({
    ...base,
    registryComplete: false,
    deployments: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1 },
      { resourceId: 'R2', ownerId: '乙', sourceRow: 2 },
    ],
    registry: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1, validFrom: '2026-01-01T00:00:00Z' },
    ],
  })
  assert.equal(result.summary.missing_registry, 0)
  assert.equal(result.summary.unresolved, 1)
  assert.match(result.rows.find(row => row.resourceId === 'R2').reason, /台账导出缺页|范围不完整/)
})

test('U02-C missing stable resource ID never gets matched by display name or IP', () => {
  const result = evaluateAssetDiscovery({
    ...base,
    deployments: [
      { resourceId: '', ownerId: '甲', sourceRow: 1, url: 'https://shared.example' },
    ],
    registry: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1, validFrom: '2026-01-01T00:00:00Z' },
    ],
  })
  assert.equal(result.summary.unresolved, 1)
  assert.equal(result.summary.matched, 0)
  assert.match(result.rows.find(row => row.status === 'unresolved').suggestedAction, /字段映射/)
})

test('U02 fixed sample: 5 deployments / 4 registry rows yields the documented 1/1/1/1/1/1/1', () => {
  const result = evaluateAssetDiscovery({
    ...base,
    deployments: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1 },
      { resourceId: 'R1', ownerId: '甲', sourceRow: 2 },
      { resourceId: 'R2', ownerId: '乙', sourceRow: 3 },
      { resourceId: 'R3', ownerId: '丙', sourceRow: 4 },
      { resourceId: '', ownerId: '未记录', sourceRow: 5, url: 'https://shared.example' },
    ],
    registry: [
      { resourceId: 'R1', ownerId: '甲', sourceRow: 1, validFrom: '2026-01-01T00:00:00Z' },
      { resourceId: 'R3', ownerId: '丁', sourceRow: 2, validFrom: '2026-01-01T00:00:00Z' },
      { resourceId: 'R4', ownerId: '戊', sourceRow: 3, validFrom: '2026-01-01T00:00:00Z' },
      { resourceId: 'R5', ownerId: '己', sourceRow: 4, validFrom: '2026-01-01T00:00:00Z', validTo: '2026-12-01T00:00:00Z' },
    ],
  })
  assert.deepEqual(result.summary, {
    matched: 1, missing_registry: 1, registry_review: 1, conflict: 1,
    unresolved: 1, duplicate: 1, historical: 1,
  })
  assert.equal(result.rows.find(row => row.status === 'matched').deployment.length, 2)
  assert.deepEqual(result.rows.find(row => row.status === 'conflict').ownerId.split(' / ').sort(), ['丙', '丁'].sort())
  assert.equal(result.rows.find(row => row.resourceId === 'R5').status, 'historical')
})

test('cross-tenant same resource ID stays separate', () => {
  const result = evaluateAssetDiscovery({
    ...base,
    deployments: [{ resourceId: 'R1', ownerId: '甲', sourceRow: 1 }],
    registry: [
      { resourceId: 'R1', orgId: 'other', ownerId: '甲', sourceRow: 1, validFrom: '2026-01-01T00:00:00Z' },
    ],
  })
  assert.equal(result.summary.missing_registry, 1)
  assert.equal(result.summary.registry_review, 0)
})

console.log(failed ? failed + ' failed' : 'asset-discovery catalog cases passed')
process.exitCode = failed ? 1 : 0
