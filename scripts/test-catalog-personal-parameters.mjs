// D04: every one of the 54 catalog modules must support a personal copy whose
// changed parameter produces a different local result, persists across reopen,
// and leaves both the builtin snapshot and the earlier personal version intact.
import './test-home-isolation.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js'
import {
  detailModuleDefinition,
  readModuleDefinition,
  reviseModuleDraft,
  saveModulePersonal,
} from '../plugins/dsh-redteam-results/lib/test-module-registry.js'
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js'

const repo = path.resolve(import.meta.dirname, '..')
const boundary = path.resolve(repo, '..', '_ref', 'tmp')
const fixture = mkdtempSync(path.join(boundary, 'module-parameterization-'))
const db = path.join(fixture, 'results.db')
const catalog = JSON.parse(fs.readFileSync(
  path.join(repo, 'plugins/dsh-redteam-results/lib/test-modules/catalog.json'), 'utf8')).modules
assert.equal(catalog.length, 54)

const cases = {
  'scope-attribution': {
    input: { resourceId: 'R', at: '2026-06-01T00:00:00Z', intervals: [
      { ownerId: 'A', from: '2026-01-01T00:00:00Z', to: '2026-07-01T00:00:00Z' },
      { ownerId: 'B', from: '2026-06-01T00:00:00Z', to: '2026-07-01T00:00:00Z' },
    ] },
    parameters: { orgAliases: { B: 'A' } },
    check: (before, after) => { assert.equal(before.status, 'conflict'); assert.equal(after.status, 'attributed'); assert.equal(after.ownerId, 'A') },
  },
  'asset-discovery': {
    input: { orgId: 'o', environment: 'prod', snapshotAt: '2026-06-01T00:00:00Z',
      deployments: [{ asset_id: 'R1', ownerId: 'A' }],
      registry: [{ asset_id: 'R1', ownerId: 'A', validFrom: '2026-01-01T00:00:00Z', validTo: '2027-01-01T00:00:00Z' }] },
    parameters: { fieldMap: { resourceId: 'asset_id' } },
    check: (before, after) => { assert.equal(before.summary.matched, 0); assert.equal(after.summary.matched, 1) },
  },
  'subdomain-discovery': {
    input: { rows: [{ tenantId: 't', domain: 'A.example.invalid.' }, { tenantId: 't', domain: 'a.example.invalid' }] },
    parameters: { trimTrailingDot: false },
    check: (before, after) => { assert.equal(before.groups.length, 1); assert.equal(after.groups.length, 2) },
  },
  'dns-origin-analysis': {
    input: { at: '2026-01-01T00:00:00Z', relations: [{ recordId: 'r', effectiveAt: '2026-06-01T00:00:00Z', currentTarget: 'C1', nextTarget: 'C2' }] },
    parameters: { evaluatedAt: '2026-06-02T00:00:00Z' },
    check: (before, after) => { assert.equal(before.rows[0].status, 'planned_change'); assert.equal(after.rows[0].status, 'replaced') },
  },
  'service-discovery': {
    input: { catalog: [{ environment: 'production', serviceId: 'S' }], services: [{ environment: 'prod', serviceId: 'S', instances: [{ instanceId: 'i' }] }] },
    parameters: { environmentMap: { prod: 'production' } },
    check: (before, after) => { assert.equal(before.rows[0].registered, false); assert.equal(after.rows[0].registered, true) },
  },
  'web-liveness': {
    input: { timezone: 'UTC', lastSample: '2026-06-01T09:56:00Z', evaluatedAt: '2026-06-01T10:00:00Z', thresholdMinutes: 5, result: 'success' },
    parameters: { maxAgeMinutes: 2 },
    check: (before, after) => { assert.equal(before.status, 'fresh_success'); assert.equal(after.status, 'stale') },
  },
  'surface-discovery': {
    input: { routes: [{ routeId: 'r1', version: '1', requirementId: 'q', useCaseVersion: 'u' }, { routeId: 'r2', version: '1', status: 'retired' }] },
    parameters: { deprecatedStatuses: ['retired'] },
    check: (before, after) => { assert.equal(before.deprecated, 0); assert.equal(after.deprecated, 1); assert.equal(after.active, 1) },
  },
  'content-discovery': {
    input: { allowListVersion: '1', allowList: ['a.js'], packagePaths: ['A.js'] },
    parameters: { caseSensitive: false },
    check: (before, after) => { assert.equal(before.status, 'diff'); assert.equal(after.status, 'match') },
  },
  'js-analysis': {
    input: { buildId: 'b', contractIds: ['A'], frontendRefs: [{ id: 'B', aliasOf: '' }] },
    parameters: { aliasMap: { B: 'A' } },
    check: (before, after) => { assert.equal(before.status, 'partial'); assert.equal(after.status, 'matched'); assert.deepEqual(after.merged, [{ id: 'B', aliasOf: 'A' }]) },
  },
  'api-schema-analysis': {
    input: { operations: [{ operationId: 'getUser', oldFields: [{ name: 'id', type: 'string' }], newFields: [{ name: 'id', type: 'string' }] }, { operationId: 'fetchUser', oldFields: [], newFields: [] }] },
    parameters: { operationRenames: { fetchUser: 'getUser' } },
    check: (before, after) => { assert.equal(before.status, 'text_only'); assert.equal(after.status, 'duplicate_operation') },
  },
  fingerprint: {
    input: { ecosystem: 'npm', artifactEcosystem: 'node', declaredRange: '^2', lockedVersion: '2.1.0', artifactVersion: '2.1.0', loadedVersion: '2.1.0' },
    parameters: { ecosystemMap: { npm: 'node' } },
    check: (before, after) => { assert.equal(before.status, 'conflict'); assert.equal(after.status, 'matched') },
  },
  'public-source-research': {
    input: { at: '2026-12-01T00:00:00Z', references: [
      { id: 'r1', version: '1', status: 'active', location: '10', checkedAt: '2025-01-01T00:00:00Z' },
      { id: 'r2', version: '1', status: 'active', location: '20', checkedAt: '2026-11-01T00:00:00Z' },
    ] },
    parameters: { validityDays: 90, evaluatedAt: '2026-12-01T00:00:00Z' },
    check: (before, after) => { assert.equal(before.valid.length, 2); assert.equal(after.valid.length, 1); assert.equal(after.expired.length, 1) },
  },
  'material-parse': {
    input: { encoding: 'utf-8', header: ['uid'], required: ['id'], rows: [['42']] },
    parameters: { columnMap: { uid: 'id' } },
    check: (before, after) => { assert.equal(before.parsedRows.length, 0); assert.equal(after.parsedRows.length, 1) },
  },
  'business-map': {
    input: { rules: [{ role: 'finance', objectType: 'invoice', action: 'approve', allow: true }, { role: 'fin', objectType: 'invoice', action: 'approve', allow: false }] },
    parameters: { roleAliases: { fin: 'finance' } },
    check: (before, after) => { assert.equal(before.conflicts.length, 0); assert.equal(after.conflicts.length, 1) },
  },
  'nday-match': {
    input: { channel: 'lts', version: '2.3', advisory: { channel: 'L-line', range: { from: '2.0', to: '2.4' } } },
    parameters: { channelMap: { lts: 'L-line' } },
    check: (before, after) => { assert.equal(before.status, 'excluded'); assert.equal(after.status, 'candidate') },
  },
  'change-research': {
    input: { changeId: 'OPS-1', fixCommit: '', buildCommit: 'abc', ancestry: '' },
    parameters: { changeMap: { 'OPS-1': 'abc' } },
    check: (before, after) => { assert.equal(before.status, 'unknown'); assert.equal(after.status, 'included') },
  },
  'component-applicability': {
    input: { conditions: [{ id: 'feature-x', required: true, value: null }], config: { feature_y: false } },
    parameters: { configKeyAliases: { 'feature-x': 'feature_y' } },
    check: (before, after) => { assert.equal(before.status, 'unknown'); assert.equal(after.status, 'not_applicable') },
  },
  'version-reproduction': {
    input: { environmentMatch: false, environmentDifferences: ['buildTime', 'timestamp'], oldResult: 'fail', newResult: 'pass' },
    parameters: { ignoredEnvironmentTags: ['buildTime', 'timestamp'] },
    check: (before, after) => { assert.equal(before.status, 'not_comparable'); assert.equal(after.status, 'reproduced') },
  },
  'variant-research': {
    input: { cases: [{ id: 'a', requirementId: 'r', branch: 'main', assertionId: 'x' }, { id: 'b', requirementId: 'r', branch: 'beta', assertionId: 'x' }] },
    parameters: { branchMap: { beta: 'main' } },
    check: (before, after) => { assert.equal(before.duplicateGroups.length, 0); assert.equal(after.duplicateGroups.length, 1) },
  },
  'template-check': {
    input: { template: { supportedFormats: ['v1'] }, report: {} },
    parameters: { defaultFormatVersion: 'v1' },
    check: (before, after) => { assert.equal(before.status, 'format_preview_required'); assert.equal(after.status, 'readable'); assert.equal(after.readable, true) },
  },
  'identity-compare': {
    input: { objectId: 'o1', records: [{ identityRef: 'a', role: 'admin', expected: 200, actual: 200 }, { identityRef: 'b', role: 'guest', expected: 403, actual: 403 }] },
    parameters: { roleDisplayNames: { admin: '管理员' } },
    check: (before, after) => { assert.equal(before.rows[0].roleDisplayName, undefined); assert.equal(after.rows[0].roleDisplayName, '管理员') },
  },
  'auth-session-test': {
    input: { clock: '2026-06-01T10:00:00Z', cases: [{ id: 'c1', expectedState: 'expired', actualState: 'valid', expectedAt: '2026-06-01T10:00:05Z', actualAt: '2026-06-01T10:00:00Z' }] },
    parameters: { clockSkewSeconds: 10 },
    check: (before, after) => { assert.equal(before.status, 'mismatch'); assert.equal(after.status, 'ok') },
  },
  'api-contract-test': {
    input: { assertions: [{ field: 'user_id', declaredType: 'string', observedType: '' }, { field: 'uid', declaredType: 'string', observedType: 'string' }] },
    parameters: { fieldAliases: { uid: 'user_id' } },
    check: (before, after) => { assert.equal(before.rows.length, 2); assert.equal(after.rows.length, 1); assert.equal(after.rows[0].status, 'match') },
  },
  'injection-test': {
    input: { changeId: 'c', tests: [{ assertionId: 'a1', status: 'passed', specVersion: 'v1' }] },
    parameters: { specVersion: 'v2' },
    check: (before, after) => { assert.equal(before.status, 'covered'); assert.equal(after.status, 'needs_mapping'); assert.deepEqual(after.outdated, ['a1']) },
  },
  'client-side-test': {
    input: { expectedText: 'a  b', actualText: 'a b' },
    parameters: { whitespacePolicy: 'collapse' },
    check: (before, after) => { assert.equal(before.status, 'text_mismatch'); assert.equal(after.status, 'match') },
  },
  'server-fetch-test': {
    input: { policyVersion: 'v2.0', cases: [{ id: 'c1', policyVersion: 'v2', expected: 'allow', actual: 'allow' }] },
    parameters: { policyVersionAliases: { 'v2.0': 'v2' } },
    check: (before, after) => { assert.equal(before.status, 'policy_version_mismatch'); assert.equal(after.status, 'ok') },
  },
  'file-boundary-test': {
    input: { cases: [{ id: 'c1', mainResult: 'ok', tempFilesAfter: 0, artifacts: ['cookie'] }] },
    parameters: { allowedArtifactKinds: ['session'] },
    check: (before, after) => { assert.equal(before.cases[0].status, 'passed'); assert.equal(after.cases[0].status, 'unexpected_artifact'); assert.deepEqual(after.cases[0].disallowedArtifacts, ['cookie']) },
  },
  'business-logic-test': {
    input: { events: [{ id: 'e1', operationId: 'op', kind: 'settle', from: 'pending', to: 'settled' }] },
    parameters: { allowedTransitions: { pending: 'processing' } },
    check: (before, after) => { assert.equal(before.status, 'ok'); assert.equal(after.status, 'invalid_transition') },
  },
  'protocol-boundary-test': {
    input: { leftFields: { a: 1, timestamp: 'x' }, rightFields: { a: 1, timestamp: 'y' } },
    parameters: { ignoredFields: ['timestamp'] },
    check: (before, after) => { assert.equal(before.status, 'semantic_difference'); assert.equal(after.status, 'match') },
  },
  'config-exposure-test': {
    input: { layers: [{ name: 'default', value: 'on' }, { name: 'env', value: 'debug' }], baseline: 'on' },
    parameters: { layerOrder: ['default', 'env'] },
    check: (before, after) => { assert.equal(before.status, 'precedence_unknown'); assert.equal(after.status, 'deviation') },
  },
  'crypto-transport-test': {
    input: { timezone: 'UTC', validTo: '2026-06-11T00:00:00Z', at: '2026-06-01T00:00:00Z', thresholdDays: 30 },
    parameters: { warningDays: 5 },
    check: (before, after) => { assert.equal(before.status, 'expiring'); assert.equal(after.status, 'valid') },
  },
  'ai-app-test': {
    input: { cases: [{ id: 'c1', expected: 'SQLi', actual: 'sqli' }] },
    parameters: { categoryMap: { sqli: 'SQLi' } },
    check: (before, after) => { assert.equal(before.status, 'regression'); assert.equal(after.status, 'ok') },
  },
  'targeted-verify': {
    input: { buildId: 'b', assertionIds: ['A1'], assertions: [{ id: 'A1', status: '通过' }] },
    parameters: { ticketStatusMap: { '通过': 'passed' } },
    check: (before, after) => { assert.equal(before.status, 'not_covered'); assert.equal(after.status, 'covered') },
  },
  'impact-proof': {
    input: { now: '2026-06-01T12:00:00Z', events: [{ objectId: 'o1', status: 'confirmed', at: '2026-06-01T11:30:00Z' }, { objectId: 'o2', status: 'confirmed', at: '2026-05-01T00:00:00Z' }] },
    parameters: { windowMinutes: 60, now: '2026-06-01T12:00:00Z' },
    check: (before, after) => { assert.equal(before.confirmedEvents, 2); assert.equal(after.confirmedEvents, 1) },
  },
  'response-diff': {
    input: { left: { a: 1, meta: { ts: 1 } }, right: { a: 1, meta: { ts: 2 } } },
    parameters: { ignoreFields: ['meta.ts'] },
    check: (before, after) => { assert.equal(before.businessDifferences, 1); assert.equal(after.businessDifferences, 0) },
  },
  'evidence-review': {
    input: { originalDigest: 'a', currentDigest: 'a', references: [{ exists: true, id: 'r' }], support: false, counter: false, reviewerRole: 'analyst' },
    parameters: { reviewerRoles: ['security-reviewer'] },
    check: (before, after) => { assert.equal(before.status, 'valid'); assert.equal(after.status, 'reviewer_not_allowed') },
  },
  'local-retest': {
    input: { issueId: 'R-1', ticketId: 'OPS-1', sameBuild: true, issueResult: 'pass', controlResult: 'pass' },
    parameters: { ticketMap: { 'OPS-1': 'R-2' } },
    check: (before, after) => { assert.equal(before.status, 'closeable'); assert.equal(after.status, 'ticket_mismatch') },
  },
  'result-summary': {
    input: { groups: [{ groupId: 'g1', sources: [{ id: 's1', active: true, owner: 'o' }] }, { groupId: 'g2', sources: [{ id: 's2', active: true, owner: 'o' }] }] },
    parameters: { groupBy: 'owner' },
    check: (before, after) => { assert.equal(before.validGroups, 2); assert.equal(after.validGroups, 1) },
  },
  'code-audit': {
    input: { fileDigest: 'a', currentDigest: 'a', currentFiles: ['new.js'], findings: [{ id: 'f1', file: 'old.js', line: 10, rule: 'r' }] },
    parameters: { fileRenameMap: { 'old.js': 'new.js' } },
    check: (before, after) => { assert.equal(before.status, 'relocated'); assert.equal(after.status, 'ok'); assert.equal(after.findings[0].mappedFile, 'new.js') },
  },
  'project-check': {
    input: { requirements: [
      { id: 'R1', text: 'same', revision: 1, owner: 'alice', assertions: [{ id: 'T1', passed: true }] },
      { id: 'R1', text: 'same', revision: 1, owner: 'a.smith', assertions: [] },
    ] },
    parameters: { ownerMap: { alice: 'a.smith' } },
    check: (before, after) => { assert.equal(before.status, 'duplicate_conflict'); assert.equal(after.status, 'ok'); assert.equal(after.completed, 1) },
  },
  'ctf-solve': {
    input: { submissions: [{ id: 's1', receiptId: 'r1', valid: true, score: 100 }] },
    parameters: { scoreScale: 0.5, competition: '线上赛' },
    check: (before, after) => { assert.equal(before.score, 100); assert.equal(after.score, 50); assert.equal(after.competition, '线上赛') },
  },
  'js-resource-discovery': {
    input: { resources: [{ id: 'src-old/app.js', manifestDigest: 'x', artifactDigest: 'x' }] },
    parameters: { buildDirectoryMap: { 'src-old': 'dist' } },
    check: (before, after) => { assert.equal(before.resources[0].id, 'src-old/app.js'); assert.equal(after.resources[0].id, 'dist/app.js') },
  },
  'js-chunk-discovery': {
    input: { routes: [{ id: 'r1', buildId: 'alias-b1', chunks: ['c1'] }], manifests: { b1: { chunks: ['c1'] } } },
    parameters: { buildAliases: { 'alias-b1': 'b1' } },
    check: (before, after) => { assert.equal(before.status, 'unverifiable'); assert.equal(after.status, 'ok'); assert.equal(after.chunks, 1) },
  },
  'sourcemap-recovery': {
    input: { buildDigest: 'a', sourceMapBuildDigest: 'a', license: 'internal-approved' },
    parameters: { allowedLicenseSources: ['internal-approved'] },
    check: (before, after) => { assert.equal(before.status, 'license_unknown'); assert.equal(after.status, 'locatable') },
  },
  'js-deobfuscation': {
    input: { compilationRecord: true, outputs: [{ id: 'M', sourceIds: ['A'], stage: 'prod' }] },
    parameters: { stageLabels: { prod: '生产构建' } },
    check: (before, after) => { assert.equal(before.outputs[0].stageLabel, 'prod'); assert.equal(after.outputs[0].stageLabel, '生产构建') },
  },
  'secret-assessment': {
    input: { alerts: [{ id: 'a1', disposition: 'revoked', review: 'verified' }] },
    parameters: { closeReviewStates: ['verified'] },
    check: (before, after) => { assert.equal(before.rows[0].status, 'pending_review'); assert.equal(after.rows[0].status, 'disposed') },
  },
  'jwt-analysis': {
    input: { timezone: 'UTC', issuer: 'auth-old', expectedIssuer: 'auth-new', purpose: 'p', expectedPurpose: 'p', exp: '2026-12-20T00:00:00Z', at: '2026-12-14T00:00:00Z' },
    parameters: { issuerAliases: { 'auth-old': 'auth-new' } },
    check: (before, after) => { assert.equal(before.status, 'issuer_mismatch'); assert.equal(after.status, 'metadata_compliant') },
  },
  'traffic-analysis': {
    input: { events: [{ seq: 1, content: 'a', at: '2026-06-01T10:00:05.123Z' }] },
    parameters: { timePrecision: 'minute' },
    check: (before, after) => { assert.equal(before.times[0], '2026-06-01T10:00:05.123Z'); assert.equal(after.times[0], '2026-06-01T10:00:00Z') },
  },
  'ad-recon': {
    input: { tenantId: 't1', orgs: { o1: 'A' }, subjects: [{ tenantId: 't1', id: 's1', orgId: 'alias-o1' }] },
    parameters: { orgAliases: { 'alias-o1': 'o1' } },
    check: (before, after) => { assert.deepEqual(before.unassigned, ['s1']); assert.deepEqual(after.orgCounts, { o1: 1 }) },
  },
  'ad-path-review': {
    input: { approval: { revokedAt: '2026-06-01T10:00:00Z' }, certificate: { disabledAt: '2026-06-01T11:00:00Z' }, lastSyncAt: '2026-06-01T11:00:00Z' },
    parameters: { allowedSyncDelayMinutes: 60 },
    check: (before, after) => { assert.equal(before.status, 'delayed'); assert.equal(after.status, 'synced') },
  },
  'host-posture': {
    input: { at: '2026-06-01T00:00:00Z', baselineVersion: '', rules: [{ status: 'compliant' }] },
    parameters: { baselineVersion: 'v2' },
    check: (before, after) => { assert.equal(before.status, 'baseline_missing'); assert.equal(after.status, 'ok'); assert.equal(after.baselineVersion, 'v2') },
  },
  'internal-service-review': {
    input: { at: '2026-06-01T00:00:00Z', approvalsComplete: true,
      approvals: [{ resourceId: 'A', id: 'ap1', validUntil: '2027-01-01T00:00:00Z' }],
      services: [{ id: 's1', resourceId: 'A', approvalId: 'ap1', group: 'g1' }, { id: 's2', resourceId: 'B', approvalId: 'ap2', group: 'g2' }] },
    parameters: { businessGroup: 'g1', serviceGroups: { A: 'g1', B: 'g2' } },
    check: (before, after) => { assert.equal(before.pending, 1); assert.equal(after.pending, 0) },
  },
  'credential-policy-audit': {
    input: { at: '2026-06-01T00:00:00Z', policies: [{ id: 'p1', group: 'G', priority: 'P1', effect: 'allow' }, { id: 'p2', group: 'G', priority: 'P2', effect: 'deny' }] },
    parameters: { priorityMap: { P1: 1, P2: 2 } },
    check: (before, after) => { assert.equal(before.status, 'needs_decision'); assert.equal(after.status, 'ok') },
  },
  'network-path-check': {
    input: { lastHealthyAt: '2026-06-01T09:50:00Z', now: '2026-06-01T10:00:00Z', maxAgeMinutes: 15 },
    parameters: { maxAgeMinutes: 5 },
    check: (before, after) => { assert.equal(before.status, 'available'); assert.equal(after.status, 'stale') },
  },
}

assert.equal(Object.keys(cases).length, 54)

let store = openStore(db)
const expected = new Map()
try {
  for (const module of catalog) {
    const definition = cases[module.id]
    assert.ok(definition, 'missing D04 case for ' + module.id)
    const source = detailModuleDefinition(store, { ref: { ownerKey: 'builtin', id: module.id } })
    assert.equal(source.sourceModuleId, module.id)
    assert.equal(source.localEvaluation.available, true)
    const personalId = 'personal-' + module.id
    saveModulePersonal(store, {
      moduleSnapshotRef: source.moduleRef,
      moduleId: personalId,
      name: source.title + '（个人）',
      rootId: '',
    })
    const v1 = readModuleDefinition(store, 'personal', personalId, 1)
    assert.equal(v1.sourceModuleId, module.id)
    assert.deepEqual(v1.parameters, source.parameters)
    const builtinBefore = (await dispatch({}, store, 'catalog.evaluate', { moduleId: module.id, input: definition.input })).result
    const personalBefore = (await dispatch({}, store, 'catalog.evaluate', {
      moduleId: personalId, moduleSnapshotRef: { ownerKey: 'personal', id: personalId, version: 1, digest: v1.digest }, input: definition.input,
    })).result
    assert.equal(personalBefore.ruleVersion, builtinBefore.ruleVersion, module.id + ' default personal rule changed')
    const revised = reviseModuleDraft(store, 'personal', {
      baseSnapshotRef: { ownerKey: 'personal', id: personalId, version: 1, digest: v1.digest },
      changes: { parameters: definition.parameters },
      reason: 'D04 parameter change ' + module.id,
    })
    assert.equal(revised.version, 2)
    const v2 = readModuleDefinition(store, 'personal', personalId, 2)
    assert.deepEqual(v2.parameters, { ...source.parameters, ...definition.parameters })
    const changed = (await dispatch({}, store, 'catalog.evaluate', {
      moduleId: personalId, moduleSnapshotRef: { ownerKey: 'personal', id: personalId, version: 2, digest: v2.digest }, input: definition.input,
    })).result
    definition.check(builtinBefore, changed)
    assert.notEqual(changed.ruleVersion, builtinBefore.ruleVersion, module.id + ' parameter change did not alter ruleVersion')
    const oldAgain = (await dispatch({}, store, 'catalog.evaluate', {
      moduleId: personalId, moduleSnapshotRef: { ownerKey: 'personal', id: personalId, version: 1, digest: v1.digest }, input: definition.input,
    })).result
    assert.equal(oldAgain.ruleVersion, builtinBefore.ruleVersion, module.id + ' old personal version changed')
    assert.deepEqual(oldAgain, personalBefore)
    const saved = await dispatch({}, store, 'catalog.case-save', {
      ownerKey: 'personal', moduleId: personalId,
      moduleSnapshotRef: { ownerKey: 'personal', id: personalId, version: 2, digest: v2.digest },
      name: module.id + ' D04 case', input: definition.input,
    })
    assert.equal(saved.result.ruleVersion, changed.ruleVersion)
    expected.set(module.id, {
      personalId, builtinBefore, personalBefore, changed, v1Digest: v1.digest, v2Digest: v2.digest, caseId: saved.case.id,
    })
  }
  console.log('ok   personal parameter changes produce distinct results for 54 modules')
} finally {
  store.close()
}

store = openStore(db)
try {
  for (const [index, module] of catalog.entries()) {
    const entry = expected.get(module.id)
    const definition = cases[module.id]
    const v1 = readModuleDefinition(store, 'personal', entry.personalId, 1)
    const v2 = readModuleDefinition(store, 'personal', entry.personalId, 2)
    assert.ok(v1 && v2, module.id + ' lost a version after reopen')
    assert.equal(v1.digest, entry.v1Digest)
    assert.equal(v2.digest, entry.v2Digest)
    const recomputed = (await dispatch({}, store, 'catalog.evaluate', {
      moduleId: entry.personalId, moduleSnapshotRef: { ownerKey: 'personal', id: entry.personalId, version: 2, digest: v2.digest }, input: definition.input,
    })).result
    assert.deepEqual(recomputed, entry.changed, module.id + ' changed after reopen')
    const old = (await dispatch({}, store, 'catalog.evaluate', {
      moduleId: entry.personalId, moduleSnapshotRef: { ownerKey: 'personal', id: entry.personalId, version: 1, digest: v1.digest }, input: definition.input,
    })).result
    assert.deepEqual(old, entry.personalBefore, module.id + ' old snapshot changed after reopen')
    const loaded = await dispatch({}, store, 'catalog.case-get', { ownerKey: 'personal', id: entry.caseId, moduleOwnerKey: 'personal' })
    assert.equal(loaded.case.stale, false)
    assert.equal(loaded.recomputed.ruleVersion, entry.changed.ruleVersion)
    const caseId = 'U' + String(index + 1).padStart(2, '0') + '-D'
    console.log('ok   ' + caseId + ' ' + module.id + ' personal parameters recompute after reopen; old snapshot unchanged')
  }
} finally {
  store.close()
  rmSync(fixture, { recursive: true, force: true })
}

console.log('54 personal parameter cases passed')
