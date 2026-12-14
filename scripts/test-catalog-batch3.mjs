import assert from 'node:assert/strict'
import {
  evaluateApiSchemaAnalysis, evaluateAuthSessionTest, evaluateBusinessMap,
  evaluateClientSideTest, evaluateDnsOrigin, evaluateIdentityCompare,
  evaluateInjectionTest, evaluateJsAnalysis, evaluatePublicSourceResearch,
  evaluateSurfaceDiscovery, evaluateTemplateCheck, evaluateVariantResearch,
} from '../plugins/dsh-redteam-results/lib/catalog-evaluator.js'

let failed = 0
function test(name, fn) {
  try { fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error.message)) }
}

test('U04-A effective change replaces C1 with C2', () => {
  const result = evaluateDnsOrigin({ at: '2026-12-14T10:00:00Z', relations: [{ recordId: 'r1', currentTarget: 'C1', nextTarget: 'C2', effectiveAt: '2026-12-14T09:00:00Z' }] })
  assert.equal(result.rows[0].status, 'replaced')
  assert.equal(result.rows[0].currentTarget, 'C2')
})
test('U04-B future change stays planned and current target stays C1', () => {
  const result = evaluateDnsOrigin({ at: '2026-12-14T10:00:00Z', relations: [{ recordId: 'r1', currentTarget: 'C1', nextTarget: 'C2', effectiveAt: '2026-12-14T11:00:00Z' }] })
  assert.equal(result.rows[0].status, 'planned_change')
  assert.equal(result.rows[0].currentTarget, 'C1')
})
test('U04-C missing effective time is unknown, not current', () => {
  const result = evaluateDnsOrigin({ at: '2026-12-14T10:00:00Z', relations: [{ recordId: 'r1', currentTarget: 'C1', nextTarget: 'C2' }] })
  assert.equal(result.rows[0].status, 'time_unknown')
})

test('U07-A two routes one covered page case gives 1/2 active coverage', () => {
  const result = evaluateSurfaceDiscovery({ routes: [
    { routeId: 'a', requirementId: 'w1', useCaseVersion: 'v1', version: 'r1' },
    { routeId: 'b', requirementId: 'w1', version: 'r1' },
  ] })
  assert.equal(result.active, 2)
  assert.equal(result.covered, 1)
  assert.equal(result.uncovered, 1)
})
test('U07-B deprecated route leaves active 1/1 and deprecated 1', () => {
  const result = evaluateSurfaceDiscovery({ routes: [
    { routeId: 'a', requirementId: 'w1', useCaseVersion: 'v1', version: 'r1' },
    { routeId: 'b', requirementId: 'w1', version: 'r1', deprecated: true },
  ] })
  assert.equal(result.active, 1)
  assert.equal(result.covered, 1)
  assert.equal(result.deprecated, 1)
})
test('U07-C missing route version does not merge across versions', () => {
  const result = evaluateSurfaceDiscovery({ routes: [{ routeId: 'a', requirementId: 'w1', useCaseVersion: 'v1' }] })
  assert.equal(result.status, 'version_unknown')
})

test('U09-A frontend A matches contract, B stays pending', () => {
  const result = evaluateJsAnalysis({ buildId: 'b1', frontendRefs: [{ id: 'A' }, { id: 'B' }], contractIds: ['A'] })
  assert.deepEqual(result.confirmed, ['A'])
  assert.deepEqual(result.pending, ['B'])
})
test('U09-B declared alias merges B into A with evidence', () => {
  const result = evaluateJsAnalysis({ buildId: 'b1', frontendRefs: [{ id: 'B', aliasOf: 'A' }], contractIds: ['A'] })
  assert.deepEqual(result.merged, [{ id: 'B', aliasOf: 'A' }])
})
test('U09-C missing build ID asks for a same-version manifest', () => {
  const result = evaluateJsAnalysis({ frontendRefs: [{ id: 'A' }], contractIds: ['A'] })
  assert.equal(result.status, 'build_unknown')
})

test('U10-A optional to required is a structural migration', () => {
  const result = evaluateApiSchemaAnalysis({ operations: [{ operationId: 'op1',
    oldFields: [{ name: 'count', type: 'integer', required: false }],
    newFields: [{ name: 'count', type: 'integer', required: true }] }] })
  assert.equal(result.status, 'migration_required')
  assert.equal(result.structuralChanges, 1)
})
test('U10-B description-only change keeps structural changes at zero', () => {
  const result = evaluateApiSchemaAnalysis({ operations: [{ operationId: 'op1',
    oldFields: [{ name: 'count', type: 'integer', required: true, description: 'old' }],
    newFields: [{ name: 'count', type: 'integer', required: true, description: 'new' }] }] })
  assert.equal(result.structuralChanges, 0)
  assert.equal(result.textChanges, 1)
})
test('U10-C duplicate operation ID stops automatic pairing', () => {
  const result = evaluateApiSchemaAnalysis({ operations: [{ operationId: 'op1' }, { operationId: 'op1' }] })
  assert.equal(result.status, 'duplicate_operation')
})

test('U12-A active reference with location remains valid', () => {
  const result = evaluatePublicSourceResearch({ references: [{ id: 'ref1', version: 'v1', status: 'active', location: 'p1' }] })
  assert.equal(result.valid.length, 1)
})
test('U12-B withdrawn source moves related opinions to review', () => {
  const result = evaluatePublicSourceResearch({ references: [{ id: 'ref1', version: 'v1', status: 'withdrawn', location: 'p1' }] })
  assert.equal(result.withdrawn.length, 1)
})
test('U12-C missing location asks for page or line', () => {
  const result = evaluatePublicSourceResearch({ references: [{ id: 'ref1', version: 'v1', status: 'active' }] })
  assert.equal(result.missingLocation.length, 1)
})

test('U14-A different roles keep separate cells', () => {
  const result = evaluateBusinessMap({ rules: [
    { role: '财务', objectType: '申请', action: '审批', allow: true },
    { role: '访客', objectType: '申请', action: '审批', allow: false },
  ] })
  assert.equal(result.matrix.length, 2)
  assert.equal(result.conflicts.length, 0)
})
test('U14-B same role/object/action with allow and deny is a conflict', () => {
  const result = evaluateBusinessMap({ rules: [
    { role: '财务', objectType: '申请', action: '审批', allow: true },
    { role: '财务', objectType: '申请', action: '审批', allow: false },
  ] })
  assert.equal(result.conflicts.length, 1)
})
test('U14-C missing action or object type is listed as undefined', () => {
  const result = evaluateBusinessMap({ rules: [{ role: '财务', objectType: '', action: '' }] })
  assert.equal(result.undefinedActions.length, 1)
})

test('U19-A same requirement/branch/assertion is duplicate coverage', () => {
  const result = evaluateVariantResearch({ cases: [
    { id: 'c1', requirementId: 'w1', branch: 'main', assertionId: 'a1' },
    { id: 'c2', requirementId: 'w1', branch: 'main', assertionId: 'a1' },
  ] })
  assert.equal(result.duplicateGroups.length, 1)
})
test('U19-B different maintenance branches are not deduplicated', () => {
  const result = evaluateVariantResearch({ cases: [
    { id: 'c1', requirementId: 'w1', branch: 'main', assertionId: 'a1' },
    { id: 'c2', requirementId: 'w1', branch: 'lts', assertionId: 'a1' },
  ] })
  assert.equal(result.duplicateGroups.length, 0)
})
test('U19-C missing assertion ID goes back for completion', () => {
  const result = evaluateVariantResearch({ cases: [{ id: 'c1', requirementId: 'w1', branch: 'main' }] })
  assert.deepEqual(result.missingAssertion, ['c1'])
})

test('U20-A supported format is readable', () => {
  const result = evaluateTemplateCheck({ template: { supportedFormats: ['v2'] }, report: { formatVersion: 'v2' } })
  assert.equal(result.status, 'readable')
})
test('U20-B retired template keeps history but cannot become a new default', () => {
  const result = evaluateTemplateCheck({ template: { retiredAt: '2026-01-01', supportedFormats: ['v2'] }, report: { formatVersion: 'v2' } })
  assert.equal(result.status, 'retired')
})
test('U20-C missing format version asks for a mapping preview', () => {
  const result = evaluateTemplateCheck({ template: {}, report: {} })
  assert.equal(result.status, 'format_preview_required')
})

test('U21-A two different identities on one object produce a valid comparison', () => {
  const result = evaluateIdentityCompare({ objectId: 'o1', records: [
    { identityRef: 'u1', expected: 'allow', actual: 'allow' },
    { identityRef: 'u2', expected: 'deny', actual: 'deny' },
  ] })
  assert.equal(result.status, 'ok')
  assert.equal(result.rows.every(row => row.status === 'match'), true)
})
test('U21-B the same identity twice is not a control', () => {
  const result = evaluateIdentityCompare({ objectId: 'o1', records: [{ identityRef: 'u1' }, { identityRef: 'u1' }] })
  assert.equal(result.status, 'no_effective_control')
})
test('U21-C missing object ID asks for a same-object sample', () => {
  const result = evaluateIdentityCompare({ records: [] })
  assert.equal(result.status, 'object_required')
})

test('U22-A expected and actual states match', () => {
  const result = evaluateAuthSessionTest({ clock: '2026-12-14T10:00:00Z', cases: [
    { id: 'expired', expectedState: 'ended', actualState: 'ended' },
    { id: 'logout', expectedState: 'ended', actualState: 'ended' },
  ] })
  assert.equal(result.status, 'ok')
})
test('U22-B expired but still active is a mismatch', () => {
  const result = evaluateAuthSessionTest({ clock: '2026-12-14T10:00:00Z', cases: [{ id: 'expired', expectedState: 'ended', actualState: 'active' }] })
  assert.equal(result.status, 'mismatch')
})
test('U22-C missing clock does not judge early or late', () => {
  const result = evaluateAuthSessionTest({ cases: [] })
  assert.equal(result.status, 'clock_unknown')
})

test('U24-A passed assertion mapped to the change counts as covered', () => {
  const result = evaluateInjectionTest({ changeId: 'R', tests: [{ id: 'T', assertionId: 'a1', status: 'passed' }] })
  assert.equal(result.status, 'covered')
})
test('U24-B skipped assertion is not covered even if the suite passed', () => {
  const result = evaluateInjectionTest({ changeId: 'R', tests: [{ id: 'T', assertionId: 'a1', status: 'skipped' }] })
  assert.equal(result.status, 'not_covered')
})
test('U24-C no assertion mapping asks for assignment', () => {
  const result = evaluateInjectionTest({ changeId: 'R', tests: [{ id: 'T', status: 'passed' }] })
  assert.equal(result.status, 'needs_mapping')
})

test('U25-A expected and actual text match', () => {
  const result = evaluateClientSideTest({ expectedText: '甲与乙', actualText: '甲与乙' })
  assert.equal(result.status, 'match')
})
test('U25-B dropped final character reports the diff index', () => {
  const result = evaluateClientSideTest({ expectedText: '甲与乙', actualText: '甲与' })
  assert.equal(result.status, 'text_mismatch')
  assert.equal(result.index, 2)
})
test('U25-C image-only snapshot needs manual review', () => {
  const result = evaluateClientSideTest({ expectedText: '甲与乙', actualText: '' })
  assert.equal(result.status, 'manual_review')
})

console.log(failed ? failed + ' failed' : 'catalog batch3 cases passed')
process.exitCode = failed ? 1 : 0
