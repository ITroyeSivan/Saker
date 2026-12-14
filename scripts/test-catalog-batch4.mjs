import assert from 'node:assert/strict'
import {
  evaluateAiApp, evaluateBusinessLogic, evaluateCodeAudit, evaluateConfigExposure,
  evaluateCryptoTransport, evaluateCtfSolve, evaluateImpactProof, evaluateJsChunkDiscovery,
  evaluateJsResourceDiscovery, evaluateProtocolBoundary, evaluateServerFetch, evaluateTargetedVerify,
} from '../plugins/dsh-redteam-results/lib/catalog-evaluator.js'

let failed = 0
function test(name, fn) {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

test('U26-A expected deny and actual deny match', () => {
  const result = evaluateServerFetch({ policyVersion: 'p1', cases: [{ id: 'c1', policyVersion: 'p1', expected: 'deny', actual: 'deny' }] })
  assert.equal(result.status, 'ok')
})
test('U26-B actual allow against expected deny is a policy failure', () => {
  const result = evaluateServerFetch({ policyVersion: 'p1', cases: [{ id: 'c1', policyVersion: 'p1', expected: 'deny', actual: 'allow' }] })
  assert.equal(result.status, 'mismatch')
})
test('U26-C missing policy version cannot be compared to latest rules', () => {
  const result = evaluateServerFetch({ cases: [{ id: 'c1', expected: 'deny', actual: 'deny' }] })
  assert.equal(result.status, 'policy_version_missing')
})

test('U28-A repeated confirm events produce no duplicate side effect', () => {
  const result = evaluateBusinessLogic({ events: [{ id: 'e1', operationId: 'op1', kind: 'confirm' }, { id: 'e2', operationId: 'op1', kind: 'confirm' }] })
  assert.equal(result.status, 'ok')
  assert.equal(result.duplicateSideEffects.length, 0)
})
test('U28-B two settle events for one operation are duplicate side effects', () => {
  const result = evaluateBusinessLogic({ events: [{ id: 'e1', operationId: 'op1', kind: 'settle' }, { id: 'e2', operationId: 'op1', kind: 'settle' }] })
  assert.equal(result.status, 'duplicate_side_effect')
})
test('U28-C missing operation ID goes to business review', () => {
  const result = evaluateBusinessLogic({ events: [{ id: 'e1', kind: 'confirm' }] })
  assert.equal(result.status, 'needs_review')
})

test('U29-A same fields across both parsers match', () => {
  const result = evaluateProtocolBoundary({ leftFields: { a: 1 }, rightFields: { a: 1 } })
  assert.equal(result.status, 'match')
})
test('U29-B empty to default is a semantic difference', () => {
  const result = evaluateProtocolBoundary({ leftFields: { a: '' }, rightFields: { a: 'default' } })
  assert.equal(result.status, 'semantic_difference')
})
test('U29-C different sample digests require re-selecting the same input', () => {
  const result = evaluateProtocolBoundary({ sampleDigest: 's1', leftDigest: 's1', rightDigest: 's2', leftFields: {}, rightFields: {} })
  assert.equal(result.status, 'input_mismatch')
})

test('U30-A workspace override wins by declared precedence and is compliant', () => {
  const result = evaluateConfigExposure({ layers: [{ name: 'default', order: 1, value: '1' }, { name: 'workspace', order: 2, value: '2' }], baseline: '2' })
  assert.equal(result.status, 'compliant')
  assert.equal(result.effective.name, 'workspace')
})
test('U30-B expired exemption turns the deviation into a finding', () => {
  const result = evaluateConfigExposure({ layers: [{ name: 'default', order: 1, value: '1' }], baseline: '2', exemptionUntil: '2026-12-01T00:00:00Z', at: '2026-12-14T00:00:00Z' })
  assert.equal(result.status, 'deviation')
})
test('U30-C missing layer precedence is unknown, not guessed', () => {
  const result = evaluateConfigExposure({ layers: [{ name: 'default', value: '1' }], baseline: '2' })
  assert.equal(result.status, 'precedence_unknown')
})

test('U31-A seven days before expiry with a seven-day threshold is expiring', () => {
  const result = evaluateCryptoTransport({ validTo: '2026-12-21T00:00:00Z', at: '2026-12-14T00:00:00Z', thresholdDays: 7, timezone: 'UTC' })
  assert.equal(result.status, 'expiring')
})
test('U31-B expiry at the evaluation time is expired', () => {
  const result = evaluateCryptoTransport({ validTo: '2026-12-14T00:00:00Z', at: '2026-12-14T00:00:00Z', thresholdDays: 7, timezone: 'UTC' })
  assert.equal(result.status, 'expired')
})
test('U31-C missing timezone is not guessed from the host', () => {
  const result = evaluateCryptoTransport({ validTo: '2026-12-21T00:00:00Z', at: '2026-12-14T00:00:00Z', thresholdDays: 7 })
  assert.equal(result.status, 'timezone_unknown')
})

test('U32-A three cases with two correct and one wrong score 2/3', () => {
  const result = evaluateAiApp({ cases: [{ id: '1', expected: 'a', actual: 'a' }, { id: '2', expected: 'b', actual: 'b' }, { id: '3', expected: 'c', actual: 'x' }] })
  assert.equal(result.accuracy, 2 / 3)
  assert.equal(result.wrong, 1)
})
test('U32-B missing result leaves evaluated 2/3 and accuracy 2/2', () => {
  const result = evaluateAiApp({ cases: [{ id: '1', expected: 'a', actual: 'a' }, { id: '2', expected: 'b', actual: 'b' }, { id: '3', expected: 'c', actual: null }] })
  assert.equal(result.evaluated, 2)
  assert.equal(result.coverage, 2 / 3)
  assert.equal(result.accuracy, 1)
})
test('U32-C missing expected label is pending annotation', () => {
  const result = evaluateAiApp({ cases: [{ id: '1', actual: 'a' }] })
  assert.equal(result.pendingLabel, 1)
})

test('U33-A work order assertion X executed and passed is covered', () => {
  const result = evaluateTargetedVerify({ buildId: 'b1', assertionIds: ['X'], assertions: [{ id: 'X', executed: true, passed: true }] })
  assert.equal(result.status, 'covered')
})
test('U33-B only Y runs, X stays uncovered', () => {
  const result = evaluateTargetedVerify({ buildId: 'b1', assertionIds: ['X'], assertions: [{ id: 'Y', executed: true, passed: true }] })
  assert.deepEqual(result.missing, ['X'])
})
test('U33-C missing build ID keeps the result but asks for version', () => {
  const result = evaluateTargetedVerify({ assertionIds: ['X'], assertions: [] })
  assert.equal(result.status, 'build_required')
})

test('U34-A three records with two confirmed unique objects report 2', () => {
  const result = evaluateImpactProof({ events: [{ objectId: 'a', status: 'confirmed' }, { objectId: 'a', status: 'confirmed' }, { objectId: 'b', status: 'confirmed' }] })
  assert.equal(result.confirmedObjects, 2)
})
test('U34-B one object left as suspected reduces confirmed objects to 1', () => {
  const result = evaluateImpactProof({ events: [{ objectId: 'a', status: 'confirmed' }, { objectId: 'b', status: 'suspected' }] })
  assert.equal(result.confirmedObjects, 1)
  assert.equal(result.suspected, 1)
})
test('U34-C missing object ID keeps event count but object count unknown', () => {
  const result = evaluateImpactProof({ events: [{ status: 'confirmed' }] })
  assert.equal(result.status, 'object_unknown')
  assert.equal(result.unknownObjects, 1)
})

test('U39-A same file digest keeps findings valid', () => {
  const result = evaluateCodeAudit({ fileDigest: 'a', currentDigest: 'a', findings: [{ id: 'f1', line: 10, rule: 'r1' }] })
  assert.equal(result.status, 'ok')
  assert.equal(result.findings[0].stale, false)
})
test('U39-B changed file digest marks findings for relocation and keeps the line', () => {
  const result = evaluateCodeAudit({ fileDigest: 'a', currentDigest: 'b', findings: [{ id: 'f1', line: 10, rule: 'r1' }] })
  assert.equal(result.status, 'relocated')
  assert.equal(result.findings[0].line, 10)
})
test('U39-C missing file revision cannot be attached to the latest file', () => {
  const result = evaluateCodeAudit({ findings: [] })
  assert.equal(result.status, 'revision_required')
})

test('U41-A one valid receipt scores once', () => {
  const result = evaluateCtfSolve({ submissions: [{ id: 's1', receiptId: 'r1', score: 100, valid: true }] })
  assert.equal(result.score, 100)
})
test('U41-B duplicate receipt does not double the score', () => {
  const result = evaluateCtfSolve({ submissions: [{ id: 's1', receiptId: 'r1', score: 100, valid: true }, { id: 's2', receiptId: 'r1', score: 100, valid: true }] })
  assert.equal(result.score, 100)
  assert.equal(result.duplicates, 1)
})
test('U41-C missing receipt keeps the solve pending', () => {
  const result = evaluateCtfSolve({ submissions: [{ id: 's1', score: 100, valid: true }] })
  assert.equal(result.status, 'pending')
})

test('U42-A two matching manifest/artifact digests report matched 2', () => {
  const result = evaluateJsResourceDiscovery({ resources: [{ id: 'a', manifestDigest: 'x', artifactDigest: 'x' }, { id: 'b', manifestDigest: 'y', artifactDigest: 'y' }] })
  assert.equal(result.matched, 2)
})
test('U42-B one same-name resource with different digest is content drift', () => {
  const result = evaluateJsResourceDiscovery({ resources: [{ id: 'a', manifestDigest: 'x', artifactDigest: 'z' }] })
  assert.equal(result.drift, 1)
})
test('U42-C missing artifact digest is manifest-only', () => {
  const result = evaluateJsResourceDiscovery({ resources: [{ id: 'a', manifestDigest: 'x' }] })
  assert.equal(result.manifestOnly, 1)
})

test('U43-A two routes sharing one chunk count two routes and one chunk', () => {
  const result = evaluateJsChunkDiscovery({ routes: [{ id: 'r1', buildId: 'b1', chunks: ['c1'] }, { id: 'r2', buildId: 'b1', chunks: ['c1'] }], manifests: { b1: { chunks: ['c1'] } } })
  assert.equal(result.routes, 2)
  assert.equal(result.chunks, 1)
})
test('U43-B a manifest from another build leaves both routes missing', () => {
  const result = evaluateJsChunkDiscovery({ routes: [{ id: 'r1', buildId: 'b1', chunks: ['c1'] }, { id: 'r2', buildId: 'b1', chunks: ['c1'] }], manifests: { b2: { chunks: ['c1'] } } })
  assert.equal(result.unverifiable, 2)
})
test('U43-C route without a manifest is unverifiable', () => {
  const result = evaluateJsChunkDiscovery({ routes: [{ id: 'r1', buildId: 'b1', chunks: ['c1'] }], manifests: {} })
  assert.equal(result.status, 'unverifiable')
})

console.log(failed ? failed + ' failed' : 'catalog batch4 cases passed')
process.exitCode = failed ? 1 : 0
