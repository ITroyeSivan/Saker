import assert from 'node:assert/strict'
import {
  evaluateAdPathReview, evaluateAdRecon, evaluateCredentialPolicyAudit,
  evaluateHostPosture, evaluateInternalServiceReview, evaluateJsDeobfuscation,
  evaluateJwtAnalysis, evaluateNetworkPathCheck, evaluateSecretAssessment,
  evaluateSourceMapRecovery, evaluateTrafficAnalysis,
} from '../plugins/dsh-redteam-results/lib/catalog-evaluator.js'

let failed = 0
function test(name, fn) {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

test('U44-A same build and allowed license is locatable', () => {
  const result = evaluateSourceMapRecovery({ buildDigest: 'a', sourceMapBuildDigest: 'a', license: 'allowed' })
  assert.equal(result.status, 'locatable')
})
test('U44-B different build stops mapping display', () => {
  const result = evaluateSourceMapRecovery({ buildDigest: 'a', sourceMapBuildDigest: 'b', license: 'allowed' })
  assert.equal(result.status, 'build_mismatch')
})
test('U44-C unknown license keeps metadata only', () => {
  const result = evaluateSourceMapRecovery({ buildDigest: 'a', sourceMapBuildDigest: 'a', license: 'unknown' })
  assert.equal(result.status, 'license_unknown')
})

test('U45-A one source to one output with a record is traceable', () => {
  const result = evaluateJsDeobfuscation({ compilationRecord: true, outputs: [{ id: 'M', sourceIds: ['A'] }] })
  assert.equal(result.status, 'traceable')
})
test('U45-B two sources to one output is multi-to-one', () => {
  const result = evaluateJsDeobfuscation({ compilationRecord: true, outputs: [{ id: 'M', sourceIds: ['A', 'B'] }] })
  assert.equal(result.status, 'multi_to_one')
})
test('U45-C no compilation record keeps files but does not guess names', () => {
  const result = evaluateJsDeobfuscation({ compilationRecord: false, outputs: [{ id: 'M', sourceIds: [] }] })
  assert.equal(result.status, 'unmapped')
})

test('U46-A revoked and reviewed alert is disposed', () => {
  const result = evaluateSecretAssessment({ alerts: [{ id: 'a1', disposition: 'revoked', review: 'passed' }] })
  assert.equal(result.rows[0].status, 'disposed')
})
test('U46-B closed but unreviewed alert is pending review', () => {
  const result = evaluateSecretAssessment({ alerts: [{ id: 'a1', disposition: 'revoked', review: 'pending' }] })
  assert.equal(result.rows[0].status, 'pending_review')
})
test('U46-C moved location links back to the old revision', () => {
  const result = evaluateSecretAssessment({ alerts: [{ id: 'a1', disposition: 'open', locationChanged: true }] })
  assert.equal(result.rows[0].status, 'relocated')
})

test('U47-A matching issuer/purpose and future expiry is metadata compliant', () => {
  const result = evaluateJwtAnalysis({ issuer: 'i', expectedIssuer: 'i', purpose: 'p', expectedPurpose: 'p', exp: '2026-12-20T00:00:00Z', at: '2026-12-14T00:00:00Z', timezone: 'UTC' })
  assert.equal(result.status, 'metadata_compliant')
})
test('U47-B different purpose is a purpose mismatch, not an auth result', () => {
  const result = evaluateJwtAnalysis({ issuer: 'i', expectedIssuer: 'i', purpose: 'p', expectedPurpose: 'q', exp: '2026-12-20T00:00:00Z', at: '2026-12-14T00:00:00Z', timezone: 'UTC' })
  assert.equal(result.status, 'purpose_mismatch')
})
test('U47-C missing timezone skips time fields', () => {
  const result = evaluateJwtAnalysis({ issuer: 'i', expectedIssuer: 'i', purpose: 'p', expectedPurpose: 'p', exp: '2026-12-20T00:00:00Z', at: '2026-12-14T00:00:00Z' })
  assert.equal(result.status, 'time_fields_skipped')
})

test('U48-A duplicate sequence with identical content counts one duplicate', () => {
  const result = evaluateTrafficAnalysis({ events: [
    { seq: 1, content: 'a' }, { seq: 2, content: 'b' }, { seq: 2, content: 'b' }, { seq: 3, content: 'c' },
  ] })
  assert.equal(result.events, 3)
  assert.equal(result.duplicates, 1)
  assert.equal(result.status, 'ok')
})
test('U48-B same sequence with different content is a conflict', () => {
  const result = evaluateTrafficAnalysis({ events: [{ seq: 1 }, { seq: 2, content: 'a' }, { seq: 2, content: 'b' }] })
  assert.equal(result.status, 'conflict')
})
test('U48-C missing sequence records a gap', () => {
  const result = evaluateTrafficAnalysis({ events: [{ seq: 1 }, { seq: 3 }] })
  assert.deepEqual(result.gaps, [{ after: 1, before: 3 }])
})

test('U49-A same display name different subject IDs stays separate', () => {
  const result = evaluateAdRecon({ tenantId: 't1', orgs: { o1: 'A', o2: 'B' }, subjects: [
    { tenantId: 't1', id: 's1', name: 'same', orgId: 'o1' },
    { tenantId: 't1', id: 's2', name: 'same', orgId: 'o2' },
  ] })
  assert.equal(result.subjects.length, 2)
  assert.deepEqual(result.orgCounts, { o1: 1, o2: 1 })
})
test('U49-B another tenant reusing the same subject ID stays out of this tenant', () => {
  const result = evaluateAdRecon({ tenantId: 't1', orgs: {}, subjects: [{ tenantId: 't2', id: 's1', name: 'x', orgId: 'o1' }] })
  assert.equal(result.subjects.length, 0)
})
test('U49-C empty organization ID enters unassigned', () => {
  const result = evaluateAdRecon({ tenantId: 't1', orgs: {}, subjects: [{ tenantId: 't1', id: 's1', orgId: '' }] })
  assert.deepEqual(result.unassigned, ['s1'])
})

test('U50-A approval and certificate disabled on the same day is synced', () => {
  const result = evaluateAdPathReview({ approval: { revokedAt: '2026-12-14' }, certificate: { disabledAt: '2026-12-14' }, lastSyncAt: '2026-12-14' })
  assert.equal(result.status, 'synced')
})
test('U50-B revoked approval with active certificate is pending revocation', () => {
  const result = evaluateAdPathReview({ approval: { revokedAt: '2026-12-14' }, certificate: { disabledAt: '' }, lastSyncAt: '2026-12-14' })
  assert.equal(result.status, 'pending_revocation')
})
test('U50-C missing last sync time does not claim sync complete', () => {
  const result = evaluateAdPathReview({ approval: { revokedAt: '2026-12-14' }, certificate: { disabledAt: '2026-12-14' } })
  assert.equal(result.status, 'sync_unknown')
})

test('U51-A two compliant and one valid exemption are counted separately', () => {
  const result = evaluateHostPosture({ baselineVersion: 'b1', at: '2026-12-14', rules: [
    { id: 'r1', status: 'compliant' }, { id: 'r2', status: 'compliant' },
    { id: 'r3', status: 'exempt', exemptionUntil: '2026-12-20' },
  ] })
  assert.deepEqual({ compliant: result.compliant, exempt: result.exempt, deviation: result.deviation }, { compliant: 2, exempt: 1, deviation: 0 })
})
test('U51-B expired exemption becomes an unresolved deviation', () => {
  const result = evaluateHostPosture({ baselineVersion: 'b1', at: '2026-12-14', rules: [{ id: 'r1', status: 'exempt', exemptionUntil: '2026-12-01' }] })
  assert.equal(result.deviation, 1)
})
test('U51-C missing baseline does not compute a compliance rate', () => {
  const result = evaluateHostPosture({ rules: [] })
  assert.equal(result.status, 'baseline_missing')
})

test('U52-A two registered services with one valid approval leaves one pending', () => {
  const result = evaluateInternalServiceReview({ at: '2026-12-14',
    services: [{ id: 's1', resourceId: 'r1', approvalId: 'a1' }, { id: 's2', resourceId: 'r2', approvalId: 'a2' }],
    approvals: [{ id: 'a1', resourceId: 'r1', validUntil: '2026-12-20' }] })
  assert.equal(result.pending, 1)
})
test('U52-B same-name approval on a different resource does not count', () => {
  const result = evaluateInternalServiceReview({ at: '2026-12-14',
    services: [{ id: 's1', resourceId: 'r1', approvalId: 'a1' }],
    approvals: [{ id: 'a1', resourceId: 'r2', validUntil: '2026-12-20' }] })
  assert.equal(result.pending, 1)
})
test('U52-C incomplete approval list is materials incomplete', () => {
  const result = evaluateInternalServiceReview({ approvalsComplete: false, services: [], approvals: [] })
  assert.equal(result.status, 'materials_incomplete')
})

test('U53-A valid exception is listed separately', () => {
  const result = evaluateCredentialPolicyAudit({ at: '2026-12-14', policies: [{ id: 'p1', group: 'A', exceptionUntil: '2026-12-20', priority: 1, effect: 'exception' }] })
  assert.equal(result.rows[0].exceptionActive, true)
})
test('U53-B expired exception falls back to the standard', () => {
  const result = evaluateCredentialPolicyAudit({ at: '2026-12-14', policies: [{ id: 'p1', group: 'A', exceptionUntil: '2026-12-01', priority: 1, effect: 'exception' }] })
  assert.equal(result.rows[0].effective, 'standard')
})
test('U53-C same-priority conflicting effects require a policy owner', () => {
  const result = evaluateCredentialPolicyAudit({ at: '2026-12-14', policies: [{ priority: 1, effect: 'allow' }, { priority: 1, effect: 'deny' }] })
  assert.equal(result.status, 'needs_decision')
})

test('U54-A fresh healthy record is available', () => {
  const result = evaluateNetworkPathCheck({ lastHealthyAt: '2026-12-14T09:58:00Z', now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 })
  assert.equal(result.status, 'available')
})
test('U54-B later disconnect marks the path disconnected and old catalog historical', () => {
  const result = evaluateNetworkPathCheck({ lastHealthyAt: '2026-12-14T09:58:00Z', disconnectedAt: '2026-12-14T09:59:00Z', now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 })
  assert.equal(result.status, 'disconnected')
})
test('U54-C no health record is unchecked, not zero online', () => {
  const result = evaluateNetworkPathCheck({ now: '2026-12-14T10:00:00Z', maxAgeMinutes: 5 })
  assert.equal(result.status, 'unchecked')
  assert.equal(result.online, null)
})

console.log(failed ? failed + ' failed' : 'catalog batch5 cases passed')
process.exitCode = failed ? 1 : 0
