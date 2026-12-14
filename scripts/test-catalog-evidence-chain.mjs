import assert from 'node:assert/strict'
import {
  evaluateChangeResearch,
  evaluateEvidenceReview,
  evaluateLocalRetest,
  evaluatePatchReviewChain,
  evaluateResponseDiff,
  evaluateVersionReproduction,
} from '../plugins/dsh-redteam-results/lib/catalog-evaluator.js'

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

test('U16-A commit is an ancestor and no revert record means history included', () => {
  const result = evaluateChangeResearch({ fixCommit: 'C', buildCommit: 'B', ancestry: 'ancestor', reverted: false })
  assert.equal(result.status, 'included')
})

test('U16-B ancestor plus a valid revert shows included but reverted', () => {
  const result = evaluateChangeResearch({ fixCommit: 'C', buildCommit: 'B', ancestry: 'ancestor', reverted: true })
  assert.equal(result.status, 'included_reverted')
  assert.match(result.reason, /撤销/)
})

test('U16-C truncated history stays unknown, never not-included', () => {
  const result = evaluateChangeResearch({ fixCommit: 'C', buildCommit: 'B', ancestry: 'unknown' })
  assert.equal(result.status, 'unknown')
  assert.match(result.reason, /不能断言不包含/)
})

test('U18-A old fails and candidate passes means the sample distinguishes the fix', () => {
  const result = evaluateVersionReproduction({ oldResult: 'fail', newResult: 'pass', environmentMatch: true })
  assert.equal(result.status, 'reproduced')
})

test('U18-B old also passes means the sample cannot distinguish the fix', () => {
  const result = evaluateVersionReproduction({ oldResult: 'pass', newResult: 'pass', environmentMatch: true })
  assert.equal(result.status, 'not_discriminating')
})

test('U18-C missing environment summary is not comparable', () => {
  const result = evaluateVersionReproduction({ oldResult: 'fail', newResult: 'pass', environmentMatch: false })
  assert.equal(result.status, 'not_comparable')
})

test('U35-A approved timestamp difference is ignored, business difference is zero', () => {
  const result = evaluateResponseDiff({
    left: { generatedAt: '2026-12-14T09:00:00Z', amount: 10 },
    right: { generatedAt: '2026-12-14T09:01:00Z', amount: 10 },
    ignoreFields: ['generatedAt'],
  })
  assert.equal(result.businessDifferences, 0)
  assert.equal(result.ignored, 1)
})

test('U35-B amount change remains a business difference while timestamp stays ignored', () => {
  const result = evaluateResponseDiff({
    left: { generatedAt: '2026-12-14T09:00:00Z', amount: 10 },
    right: { generatedAt: '2026-12-14T09:01:00Z', amount: 12 },
    ignoreFields: ['generatedAt'],
  })
  assert.equal(result.businessDifferences, 1)
  assert.equal(result.ignored, 1)
  assert.equal(result.differences.find(item => item.path === 'amount').right, 12)
})

test('U35-C missing field is distinct from explicit empty value', () => {
  const result = evaluateResponseDiff({ left: { field: '' }, right: {}, ignoreFields: [] })
  assert.equal(result.missingFields, 1)
  assert.match(result.differences[0].reason, /缺失与显式空值不同/)
})

test('U36-A same digest and readable references keep the opinion valid', () => {
  const result = evaluateEvidenceReview({
    originalDigest: 'a', currentDigest: 'a',
    references: [{ id: 'req-1', exists: true }],
  })
  assert.equal(result.status, 'valid')
})

test('U36-B changed digest makes the old opinion stale but keeps its reason', () => {
  const result = evaluateEvidenceReview({
    originalDigest: 'a', currentDigest: 'b',
    references: [{ id: 'req-1', exists: true }],
  })
  assert.equal(result.status, 'stale')
  assert.match(result.reason, /仍保留理由/)
})

test('U36-C missing reference is a gap, not an automatic acceptance', () => {
  const result = evaluateEvidenceReview({
    originalDigest: 'a', currentDigest: 'a',
    references: [{ id: 'req-missing', exists: false }],
  })
  assert.equal(result.status, 'missing_reference')
  assert.deepEqual(result.missing, ['req-missing'])
})

test('U37-A issue and control both pass in the same build, close is suggested', () => {
  const result = evaluateLocalRetest({ issueResult: 'pass', controlResult: 'pass', sameBuild: true })
  assert.equal(result.status, 'closeable')
})

test('U37-B failed control keeps the ticket open', () => {
  const result = evaluateLocalRetest({ issueResult: 'pass', controlResult: 'fail', sameBuild: true })
  assert.equal(result.status, 'control_failed')
})

test('U37-C issue passes but missing control means wait for the control', () => {
  const result = evaluateLocalRetest({ issueResult: 'pass', controlResult: 'missing', sameBuild: true })
  assert.equal(result.status, 'needs_control')
})

test('U37-D different build cannot be compared', () => {
  const result = evaluateLocalRetest({ issueResult: 'pass', controlResult: 'pass', sameBuild: false })
  assert.equal(result.status, 'not_comparable')
})

test('B chain: five columns all carry evidence and produce complete', () => {
  const result = evaluatePatchReviewChain({
    fingerprint: { packageName: 'demo-lib', ecosystem: 'npm', declaredRange: '^2', lockedVersion: '2.1.0', artifactVersion: '2.1.0', loadedVersion: '2.1.0' },
    change: { fixCommit: 'C', buildCommit: 'B', ancestry: 'ancestor', reverted: false },
    reproduction: { oldResult: 'fail', newResult: 'pass', environmentMatch: true },
    response: { left: { generatedAt: '09:00', amount: 10 }, right: { generatedAt: '09:01', amount: 10 }, ignoreFields: ['generatedAt'] },
    evidence: { originalDigest: 'a', currentDigest: 'a', references: [{ id: 'req-1', exists: true }] },
  })
  assert.equal(result.verdict, 'complete')
  assert.deepEqual(result.missing, [])
  assert.deepEqual(result.columns, {
    versionEvidence: 'matched', patchInclusion: 'included', regression: 'reproduced',
    deployment: 'consistent', evidence: 'valid',
  })
})

test('B chain: a missing loaded version keeps deployment unknown and cannot claim complete', () => {
  const result = evaluatePatchReviewChain({
    fingerprint: { packageName: 'demo-lib', ecosystem: 'npm', declaredRange: '^2', lockedVersion: '2.1.0', artifactVersion: '2.1.0' },
    change: { fixCommit: 'C', buildCommit: 'B', ancestry: 'ancestor', reverted: false },
    reproduction: { oldResult: 'fail', newResult: 'pass', environmentMatch: true },
    evidence: { originalDigest: 'a', currentDigest: 'a', references: [{ id: 'req-1', exists: true }] },
  })
  assert.equal(result.verdict, 'partial')
  assert.deepEqual(result.missing, ['deployment'])
  assert.match(result.reason, /部署/)
})

console.log(failed ? failed + ' failed' : 'evidence chain catalog cases passed')
process.exitCode = failed ? 1 : 0
