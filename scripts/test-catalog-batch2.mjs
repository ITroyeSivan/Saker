import assert from 'node:assert/strict'
import {
  evaluateApiContractTest,
  evaluateContentDiscovery,
  evaluateFileBoundary,
  evaluateMaterialParse,
  evaluateProjectCheck,
  evaluateResultSummary,
  evaluateScopeAttribution,
  evaluateServiceDiscovery,
  evaluateSubdomainDiscovery,
  evaluateWebLiveness,
} from '../plugins/dsh-redteam-results/lib/catalog-evaluator.js'

let failed = 0
function test(name, fn) {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

test('U01-A left-closed right-open date attributes to the new owner', () => {
  const result = evaluateScopeAttribution({
    resourceId: 'R', at: '2026-06-01T00:00:00Z',
    intervals: [
      { ownerId: '甲', from: '2026-01-01T00:00:00Z', to: '2026-06-01T00:00:00Z' },
      { ownerId: '乙', from: '2026-06-01T00:00:00Z', to: '2026-12-01T00:00:00Z' },
    ],
  })
  assert.equal(result.status, 'attributed')
  assert.equal(result.ownerId, '乙')
})
test('U01-B overlapping intervals produce a conflict', () => {
  const result = evaluateScopeAttribution({
    resourceId: 'R', at: '2026-06-01T00:00:00Z',
    intervals: [
      { ownerId: '甲', from: '2026-01-01T00:00:00Z', to: '2026-06-02T00:00:00Z' },
      { ownerId: '乙', from: '2026-06-01T00:00:00Z', to: '2026-12-01T00:00:00Z' },
    ],
  })
  assert.equal(result.status, 'conflict')
  assert.deepEqual(result.owners.sort(), ['乙', '甲'].sort())
})
test('U01-C missing decision date keeps the timeline and asks for a date', () => {
  const result = evaluateScopeAttribution({ resourceId: 'R', intervals: [] })
  assert.equal(result.status, 'missing_date')
})

test('U03-A trailing dot and case are normalized within one tenant', () => {
  const result = evaluateSubdomainDiscovery({ rows: [
    { tenantId: 't1', domain: 'A.example.invalid.', sourceRow: 1 },
    { tenantId: 't1', domain: 'a.example.invalid', sourceRow: 2 },
  ] })
  assert.equal(result.groups.length, 1)
  assert.equal(result.groups[0].sources.length, 2)
})
test('U03-B a second tenant stays separate', () => {
  const result = evaluateSubdomainDiscovery({ rows: [
    { tenantId: 't1', domain: 'a.example.invalid', sourceRow: 1 },
    { tenantId: 't2', domain: 'a.example.invalid', sourceRow: 2 },
  ] })
  assert.equal(result.groups.length, 2)
})
test('U03-C missing tenant is unassigned, not merged across organizations', () => {
  const result = evaluateSubdomainDiscovery({ rows: [{ domain: 'a.example.invalid', sourceRow: 1 }] })
  assert.equal(result.unassigned.length, 1)
})

test('U05-A one service two instances under the right environment', () => {
  const result = evaluateServiceDiscovery({
    services: [{ environment: 'prod', serviceId: 'S', instances: [{ instanceId: 'a' }, { instanceId: 'b' }] }],
    catalog: [{ environment: 'prod', serviceId: 'S' }],
  })
  assert.equal(result.rows[0].registered, true)
  assert.equal(result.rows[0].instanceCount, 2)
})
test('U05-B catalog only in test leaves prod pending registration', () => {
  const result = evaluateServiceDiscovery({
    services: [{ environment: 'prod', serviceId: 'S', instances: [{ instanceId: 'a' }] }],
    catalog: [{ environment: 'test', serviceId: 'S' }],
  })
  assert.equal(result.rows[0].registered, false)
})
test('U05-C missing instance ID counts the service but not the instance count', () => {
  const result = evaluateServiceDiscovery({
    services: [{ environment: 'prod', serviceId: 'S', instances: [{ instanceId: '' }] }],
    catalog: [{ environment: 'prod', serviceId: 'S' }],
  })
  assert.equal(result.rows[0].instanceCountKnown, false)
  assert.equal(result.rows[0].missingInstanceIds, 1)
})

test('U06-A fresh success within threshold', () => {
  const result = evaluateWebLiveness({
    lastSample: '2026-12-14T09:56:00Z', evaluatedAt: '2026-12-14T10:00:00Z',
    thresholdMinutes: 5, result: 'success', timezone: 'UTC',
  })
  assert.equal(result.status, 'fresh_success')
})
test('U06-B old sample is stale, not offline', () => {
  const result = evaluateWebLiveness({
    lastSample: '2026-12-14T09:54:00Z', evaluatedAt: '2026-12-14T10:00:00Z',
    thresholdMinutes: 5, result: 'success', timezone: 'UTC',
  })
  assert.equal(result.status, 'stale')
})
test('U06-C missing timezone pauses ordering', () => {
  const result = evaluateWebLiveness({ lastSample: '2026-12-14T09:56:00Z', evaluatedAt: '2026-12-14T10:00:00Z', thresholdMinutes: 5, result: 'success' })
  assert.equal(result.status, 'unknown_timezone')
})

test('U08-A allow list a,b and package a,c reports missing b and extra c', () => {
  const result = evaluateContentDiscovery({ allowListVersion: 'v1', allowList: ['a', 'b'], packagePaths: ['a', 'c'] })
  assert.deepEqual(result.missing, ['b'])
  assert.deepEqual(result.extra, ['c'])
})
test('U08-B subdirectory path does not satisfy a root file', () => {
  const result = evaluateContentDiscovery({ allowListVersion: 'v1', allowList: ['a', 'b'], packagePaths: ['a', 'sub/b'] })
  assert.deepEqual(result.missing, ['b'])
  assert.deepEqual(result.extra, ['sub/b'])
})
test('U08-C missing allow-list version only shows package contents', () => {
  const result = evaluateContentDiscovery({ packagePaths: ['a'] })
  assert.equal(result.status, 'package_only')
})

test('U13-A missing required column isolates only that row', () => {
  const result = evaluateMaterialParse({
    header: ['a', 'b', 'c'], required: ['a', 'b'],
    rows: [['1', '2', '3'], ['4', '', '6']],
  })
  assert.equal(result.parsedRows.length, 1)
  assert.equal(result.isolatedRows.length, 1)
  assert.deepEqual(result.isolatedRows[0].missing, ['b'])
})
test('U13-B missing optional column keeps all rows', () => {
  const result = evaluateMaterialParse({
    header: ['a', 'b', 'c'], required: ['a', 'b'],
    rows: [['1', '2', ''], ['4', '5', '']],
  })
  assert.equal(result.parsedRows.length, 2)
  assert.equal(result.isolatedRows.length, 0)
})
test('U13-C unknown encoding requires a preview before parsing', () => {
  const result = evaluateMaterialParse({ encoding: 'unknown', header: ['a'], required: ['a'], rows: [] })
  assert.equal(result.status, 'encoding_preview_required')
})

test('U23-A declared integer and observed integer match', () => {
  const result = evaluateApiContractTest({ assertions: [{ field: 'count', declaredType: 'integer', observedType: 'integer' }] })
  assert.equal(result.rows[0].status, 'match')
})
test('U23-B observed string is a type mismatch', () => {
  const result = evaluateApiContractTest({ assertions: [{ field: 'count', declaredType: 'integer', observedType: 'string' }] })
  assert.equal(result.rows[0].status, 'type_mismatch')
})
test('U23-C missing observed type is unobserved, not a type error', () => {
  const result = evaluateApiContractTest({ assertions: [{ field: 'count', declaredType: 'integer' }] })
  assert.equal(result.rows[0].status, 'unobserved')
})

test('U27-A conversion with zero temp files passes both assertions', () => {
  const result = evaluateFileBoundary({ cases: [{ id: 'c1', mainResult: 'converted', tempFilesAfter: 0 }] })
  assert.equal(result.cases[0].status, 'passed')
})
test('U27-B one leftover temp file is a cleanup failure', () => {
  const result = evaluateFileBoundary({ cases: [{ id: 'c1', mainResult: 'converted', tempFilesAfter: 1 }] })
  assert.equal(result.cases[0].status, 'cleanup_failed')
})
test('U27-C missing cleanup record keeps main result but marks cleanup unknown', () => {
  const result = evaluateFileBoundary({ cases: [{ id: 'c1', mainResult: 'converted' }] })
  assert.equal(result.cases[0].mainResult, 'converted')
  assert.equal(result.cases[0].status, 'cleanup_unknown')
})

test('U38-A three sources across two groups with one negative still yields two valid groups', () => {
  const result = evaluateResultSummary({
    groups: [
      { groupId: 'g1', sources: [{ id: 'a', active: true }, { id: 'b', active: false }] },
      { groupId: 'g2', sources: [{ id: 'c', active: true }] },
    ],
  })
  assert.equal(result.validGroups, 2)
  assert.equal(result.history, 3)
})
test('U38-B both sources in the first group negative leaves one valid group and history intact', () => {
  const result = evaluateResultSummary({
    groups: [
      { groupId: 'g1', sources: [{ id: 'a', active: false }, { id: 'b', active: false }] },
      { groupId: 'g2', sources: [{ id: 'c', active: true }] },
    ],
  })
  assert.equal(result.validGroups, 1)
  assert.equal(result.history, 3)
})
test('U38-C an uncomputed group stays pending instead of becoming zero', () => {
  const result = evaluateResultSummary({
    groups: [
      { groupId: 'g1', computed: false, sources: [{ id: 'a', active: true }] },
      { groupId: 'g2', sources: [{ id: 'c', active: true }] },
    ],
  })
  assert.equal(result.pendingGroups, 1)
  assert.equal(result.validGroups, 1)
})

test('U40-A two requirements passed and one not run gives 2/3', () => {
  const result = evaluateProjectCheck({
    requirements: [
      { id: 'w1', text: 'W1', assertions: [{ id: 'a1', passed: true }] },
      { id: 'w2', text: 'W2', assertions: [{ id: 'a2', passed: true }] },
      { id: 'w3', text: 'W3' },
    ],
  })
  assert.equal(result.completed, 2)
  assert.equal(result.notRun, 1)
})
test('U40-B a requirement mapped only to a failed assertion is failed', () => {
  const result = evaluateProjectCheck({
    requirements: [{ id: 'w1', text: 'W1', assertions: [{ id: 'other', passed: false }] }],
  })
  assert.equal(result.failed, 1)
})
test('U40-C same requirement ID with different text pauses the summary', () => {
  const result = evaluateProjectCheck({
    requirements: [
      { id: 'w1', text: 'W1' },
      { id: 'w1', text: 'W1 changed' },
    ],
  })
  assert.equal(result.status, 'duplicate_conflict')
})

console.log(failed ? failed + ' failed' : 'catalog batch2 cases passed')
process.exitCode = failed ? 1 : 0
