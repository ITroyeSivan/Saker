import assert from 'node:assert/strict'
import {
  evaluateComponentApplicability,
  evaluateFingerprint,
  evaluateNdayMatch,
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

test('U11-A declared, locked, delivered and loaded versions agree', () => {
  const result = evaluateFingerprint({
    packageName: 'demo-lib', ecosystem: 'npm', declaredRange: '^2',
    lockedVersion: '2.1.0', artifactVersion: '2.1.0', loadedVersion: '2.1.0',
  })
  assert.equal(result.status, 'matched')
  assert.deepEqual(result.columns, { declared: '^2', locked: '2.1.0', delivered: '2.1.0', loaded: '2.1.0' })
  assert.equal(result.conflicts.length, 0)
})

test('U11-B artifact version differs from lock and both columns stay visible', () => {
  const result = evaluateFingerprint({
    packageName: 'demo-lib', ecosystem: 'npm', declaredRange: '^2',
    lockedVersion: '2.1.0', artifactVersion: '2.2.0',
  })
  assert.equal(result.status, 'conflict')
  assert.equal(result.columns.locked, '2.1.0')
  assert.equal(result.columns.delivered, '2.2.0')
  assert.match(result.conflicts[0].reason, /不一致/)
})

test('U11-C missing artifact evidence cannot be reported as a runtime version', () => {
  const result = evaluateFingerprint({
    packageName: 'demo-lib', ecosystem: 'npm', declaredRange: '^2', lockedVersion: '2.1.0',
  })
  assert.equal(result.status, 'partial')
  assert.equal(result.columns.delivered, null)
  assert.match(result.note, /不能标运行版本/)
})

test('U15-A L-line 2.3 is a candidate inside [2.0,2.4)', () => {
  const result = evaluateNdayMatch({
    channel: 'L', version: '2.3.0',
    advisory: { channel: 'L', range: { from: '2.0.0', to: '2.4.0' } },
  })
  assert.equal(result.status, 'candidate')
})

test('U15-B 2.4 is excluded by the open upper bound', () => {
  const result = evaluateNdayMatch({
    channel: 'L', version: '2.4.0',
    advisory: { channel: 'L', range: { from: '2.0.0', to: '2.4.0' } },
  })
  assert.equal(result.status, 'excluded')
})

test('U15-C missing channel stays unknown instead of borrowing another line', () => {
  const result = evaluateNdayMatch({
    channel: '', version: '2.3.0',
    advisory: { channel: 'L', range: { from: '2.0.0', to: '2.4.0' } },
  })
  assert.equal(result.status, 'unknown')
  assert.match(result.reason, /发行渠道/)
})

test('U17-A all required conditions true is satisfied', () => {
  const result = evaluateComponentApplicability({
    conditions: [
      { id: 'line', required: true, value: true, evidence: 'build.json' },
      { id: 'feature', required: true, value: true, evidence: 'config.json' },
    ],
  })
  assert.equal(result.status, 'satisfied')
})

test('U17-B one required condition false is not applicable and cites it', () => {
  const result = evaluateComponentApplicability({
    conditions: [
      { id: 'line', required: true, value: true, evidence: 'build.json' },
      { id: 'feature', required: true, value: false, evidence: 'config.json' },
    ],
  })
  assert.equal(result.status, 'not_applicable')
  assert.match(result.reason, /feature/)
})

test('U17-C missing condition value is unknown, never false', () => {
  const result = evaluateComponentApplicability({
    conditions: [
      { id: 'line', required: true, value: true, evidence: 'build.json' },
      { id: 'feature', required: true, value: null, evidence: '' },
    ],
  })
  assert.equal(result.status, 'unknown')
  assert.match(result.reason, /不能按假处理/)
})

test('B sample combines fingerprint, advisory range and condition tree without covering a missing column', () => {
  const fingerprint = evaluateFingerprint({
    packageName: 'demo-lib', ecosystem: 'npm', declaredRange: '^2',
    lockedVersion: '2.3.0', artifactVersion: '2.3.0', loadedVersion: '2.2.0',
  })
  const advisory = evaluateNdayMatch({
    channel: 'L', version: fingerprint.columns.delivered,
    advisory: { channel: 'L', range: { from: '2.0.0', to: '2.4.0' } },
  })
  const applicability = evaluateComponentApplicability({
    conditions: [
      { id: 'line', required: true, value: true, evidence: 'build.json' },
      { id: 'feature', required: true, value: null, evidence: '' },
    ],
  })
  assert.equal(fingerprint.status, 'conflict')
  assert.equal(advisory.status, 'candidate')
  assert.equal(applicability.status, 'unknown')
  assert.equal(fingerprint.columns.delivered, '2.3.0')
  assert.equal(fingerprint.columns.loaded, '2.2.0')
})

console.log(failed ? failed + ' failed' : 'component review catalog cases passed')
process.exitCode = failed ? 1 : 0
