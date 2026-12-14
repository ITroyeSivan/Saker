import assert from 'node:assert/strict'
import {
  evaluateAiApp, evaluateNetworkPathCheck, evaluateProjectCheck,
  evaluateResultSummary, evaluateScopeAttribution,
} from '../plugins/dsh-redteam-results/lib/catalog-evaluator.js'

let failed = 0
function test(name, fn) {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

test('U38 null source is excluded instead of making a valid group', () => {
  const result = evaluateResultSummary({ groups: [{ groupId: 'G1', sources: [null] }] })
  assert.equal(result.validGroups, 0)
  assert.equal(result.history, 1)
  assert.equal(result.invalidSources.length, 1)
  assert.equal(result.invalidSources[0].reason, 'empty_source')
})

test('U38 missing id, inactive, expired and empty evidence are separate reasons', () => {
  const result = evaluateResultSummary({ groups: [{ groupId: 'G1', sources: [
    {}, { id: 'e' }, { id: 'a', active: false }, { id: 'b', active: true, status: 'expired' },
    { id: 'c', active: true, evidenceCount: 0 }, { id: 'd', active: true, evidenceCount: 1 },
  ] }] })
  assert.equal(result.validGroups, 1)
  assert.deepEqual(result.invalidSources.map(row => row.reason).sort(), [
    'inactive', 'missing_active', 'missing_source_id', 'no_evidence', 'source_expired',
  ])
})

test('U40 blank requirement id cannot pass', () => {
  const result = evaluateProjectCheck({ requirements: [{ assertions: [{ id: 'T1', passed: true }] }] })
  assert.equal(result.completed, 0)
  assert.equal(result.notRun, 1)
  assert.equal(result.rows[0].reason, 'missing_requirement_id')
})

test('U40 duplicate same id and text counts once', () => {
  const row = { id: 'R1', text: 'same', revision: 1, assertions: [{ id: 'T1', passed: true }] }
  const result = evaluateProjectCheck({ requirements: [row, row] })
  assert.equal(result.total, 1)
  assert.equal(result.completed, 1)
  assert.equal(result.rows[0].duplicates, 1)
})

test('U40 shared assertion does not automatically pass two requirements', () => {
  const result = evaluateProjectCheck({ requirements: [
    { id: 'R1', text: 'one', assertions: [{ id: 'T1', passed: true }] },
    { id: 'R2', text: 'two', assertions: [{ id: 'T1', passed: true }] },
  ] })
  assert.equal(result.completed, 0)
  assert.equal(result.notRun, 2)
  assert(result.rows.every(row => row.ambiguousAssertions.includes('T1')))
})

test('U40 missing assertion id and three requirements with two mapped leave 2/3', () => {
  const missingAssertion = evaluateProjectCheck({ requirements: [{ id: 'R1', text: 'one', assertions: [{ passed: true }] }] })
  assert.equal(missingAssertion.completed, 0)
  assert.equal(missingAssertion.rows[0].invalidAssertions[0].reason, 'missing_assertion_id')
  const result = evaluateProjectCheck({ requirements: [
    { id: 'R1', text: 'one', assertions: [{ id: 'T1', passed: true }] },
    { id: 'R2', text: 'two', assertions: [{ id: 'T2', passed: true }] },
    { id: 'R3', text: 'three' },
  ] })
  assert.equal(result.completed, 2)
  assert.equal(result.total, 3)
  assert.equal(result.notRun, 1)
})

test('U01 invalid, inverted and missing interval bounds are not attributed', () => {
  const base = { resourceId: 'R', at: '2026-06-01' }
  for (const interval of [
    { ownerId: 'A', from: 'bad-date', to: '2026-07-01' },
    { ownerId: 'A', from: '2026-07-01', to: '2026-06-01' },
    { ownerId: 'A', from: '', to: '' },
  ]) {
    const result = evaluateScopeAttribution({ ...base, intervals: [interval] })
    assert.equal(result.status, 'time_invalid')
    assert.equal(result.invalid.length, 1)
  }
})

test('U01 left-closed right-open boundary remains exact', () => {
  const result = evaluateScopeAttribution({ resourceId: 'R', at: '2026-06-01',
    intervals: [{ ownerId: '甲', from: '2026-01-01', to: '2026-06-01' }, { ownerId: '乙', from: '2026-06-01', to: '2026-07-01' }] })
  assert.equal(result.status, 'attributed')
  assert.equal(result.ownerId, '乙')
})

test('U32 pending label is not evaluated and uses evaluated-only accuracy', () => {
  const result = evaluateAiApp({ cases: [
    { id: '1', expected: 'A', actual: 'A' },
    { id: '2', actual: 'B' },
  ] })
  assert.equal(result.evaluated, 1)
  assert.equal(result.correct, 1)
  assert.equal(result.pendingLabel, 1)
  assert.equal(result.accuracy, 1)
  assert.equal(result.coverage, 0.5)
})

test('U32 empty and duplicate cases do not inflate accuracy', () => {
  const empty = evaluateAiApp({ cases: [] })
  assert.equal(empty.status, 'no_cases')
  assert.equal(empty.accuracy, null)
  const duplicated = evaluateAiApp({ cases: [
    { id: '1', expected: 'A', actual: 'A' },
    { id: '1', expected: 'A', actual: 'A' },
  ] })
  assert.equal(duplicated.evaluated, 1)
  assert.equal(duplicated.duplicates, 1)
})

test('U54 invalid time, future time, invalid now and missing threshold are not available', () => {
  const invalid = evaluateNetworkPathCheck({ lastHealthyAt: 'bad-date', now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 })
  assert.equal(invalid.status, 'invalid_time')
  assert.equal(invalid.online, null)
  const future = evaluateNetworkPathCheck({ lastHealthyAt: '2027-01-01T00:00:00Z', now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 })
  assert.equal(future.status, 'future_time')
  assert.equal(future.online, null)
  const invalidNow = evaluateNetworkPathCheck({ lastHealthyAt: '2026-12-14T09:58:00Z', now: 'bad-now', maxAgeMinutes: 5 })
  assert.equal(invalidNow.status, 'invalid_now')
  const missingThreshold = evaluateNetworkPathCheck({ lastHealthyAt: '2026-12-14T09:58:00Z', now: '2026-12-14T10:00:00Z' })
  assert.equal(missingThreshold.status, 'missing_threshold')
})

test('U54 normal, stale and disconnected remain distinct', () => {
  assert.equal(evaluateNetworkPathCheck({ lastHealthyAt: '2026-12-14T09:58:00Z', now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 }).status, 'available')
  assert.equal(evaluateNetworkPathCheck({ lastHealthyAt: '2026-12-14T09:50:00Z', now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 }).status, 'stale')
  assert.equal(evaluateNetworkPathCheck({ lastHealthyAt: '2026-12-14T09:58:00Z', disconnectedAt: '2026-12-14T09:59:00Z', now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 }).status, 'disconnected')
})

console.log(failed ? failed + ' failed' : 'catalog release repair cases passed')
process.exitCode = failed ? 1 : 0
