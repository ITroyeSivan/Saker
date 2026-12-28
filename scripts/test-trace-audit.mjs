import assert from 'node:assert/strict'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openStore, insertTrace, sessionStats, recordCorrection, listCorrections } from '../plugins/dsh-trace-vault/lib/store.js'
import {
  auditTraceSession, buildTraceAudit, classifyMessageSource, readTraceRows, readTranscriptSummary,
} from '../plugins/dsh-trace-vault/lib/audit.js'
import { testTempRoot } from './lib/test-temp-root.mjs'

const root = mkdtempSync(join(testTempRoot(import.meta.url), 'saker-trace-audit-'))
const dbPath = join(root, 'traces.db')
const transcriptPath = join(root, 'session.v4.jsonl.zstd')
const sha = value => createHash('sha256').update(value).digest('hex')
let failed = 0
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)) }
}

function writeFrames(events) {
  const frames = events.map(event => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))
  fs.writeFileSync(transcriptPath, Buffer.concat(frames))
}

try {
  const store = openStore(dbPath, { retentionDays: 3650 })
  const sessionId = 's1'
  const base = Date.parse('2026-03-01T00:00:00Z')
  insertTrace(store, { id: 's1:c1', sessionId, mode: 'pentest', tool: 'pwsh', args: 'SECRET-MARKER-123', result: 'ok SECRET-MARKER-123', outcome: 'ok', createdAt: '2026-03-01 00:00:01', recordType: 'call', sourceKind: 'call', resultId: 'r1' })
  insertTrace(store, { id: 's1:c2', sessionId, mode: 'pentest', tool: 'fetch', args: '{}', result: '', outcome: 'running', createdAt: '2026-03-01 00:00:02', recordType: 'call', sourceKind: 'call' })
  insertTrace(store, { id: 's1:human:saker-auto-1', sessionId, mode: 'pentest', tool: '(intervention)', args: 'auto SECRET-MARKER-123', result: '', outcome: 'ok', createdAt: '2026-03-01 00:00:03', recordType: 'message', sourceKind: 'auto', sourceId: 'saker-auto-1' })
  insertTrace(store, { id: 's1:human:11111111-1111-4111-8111-111111111111', sessionId, mode: 'pentest', tool: '(intervention)', args: 'client', result: '', outcome: 'ok', createdAt: '2026-03-01 00:00:04', recordType: 'message', sourceKind: 'client', sourceId: '11111111-1111-4111-8111-111111111111' })
  insertTrace(store, { id: 's1:human:confirmed-1', sessionId, mode: 'pentest', tool: '(intervention)', args: 'confirmed', result: '', outcome: 'ok', createdAt: '2026-03-01 00:00:05', recordType: 'message', sourceKind: 'confirmed-human', sourceId: 'confirmed-1' })
  insertTrace(store, { id: 's1:human:mystery-1', sessionId, mode: 'pentest', tool: '(intervention)', args: 'unknown', result: '', outcome: 'ok', createdAt: '2026-03-01 00:00:06', recordType: 'message', sourceKind: 'unknown', sourceId: 'mystery-1' })
  insertTrace(store, { id: 's1:message:runtime-1', sessionId, mode: 'pentest', tool: '(message)', args: 'runtime', result: '', outcome: 'ok', createdAt: '2026-03-01 00:00:07', recordType: 'message', sourceKind: 'auto', sourceId: 'runtime-1' })
  store.close()

  const events = [
    { type: 'session', version: 4, id: sessionId, createdAt: base, cwd: 'fixture', agentPreset: 'pentest' },
    { type: 'turn/start', seq: 1, time: base + 1000, data: { turn: 1 } },
    { type: 'user/message', seq: 2, time: base + 1100, data: { id: 'saker-auto-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'auto' }] } },
    { type: 'user/message', seq: 3, time: base + 1200, data: { id: '11111111-1111-4111-8111-111111111111', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: 'client' }] } },
    { type: 'user/message', seq: 4, time: base + 1300, data: { id: 'confirmed-1', source: { kind: 'user', confirmedHuman: true }, content: [{ type: 'text', text: 'confirmed' }] } },
    { type: 'user/message', seq: 5, time: base + 1400, data: { id: 'mystery-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'unknown' }] } },
    { type: 'tool/call', seq: 6, time: base + 1500, data: { callId: 'c1', name: 'pwsh', arguments: '{}' } },
    { type: 'tool/result', seq: 7, time: base + 1600, data: { message: { id: 'r1', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'ok SECRET-MARKER-123' }] } } },
    { type: 'tool/result', seq: 8, time: base + 1700, data: { message: { id: 'r1', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'duplicate' }] } } },
    { type: 'tool/call', seq: 9, time: base + 1800, data: { callId: 'c2', name: 'fetch', arguments: '{}' } },
    { type: 'tool/result', seq: 10, time: base + 1900, data: { message: { id: 'r3', source: { kind: 'tool', callId: 'c3' }, toolCallId: 'c3', content: [{ type: 'text', text: 'orphan' }] } } },
    { type: 'tool/call', seq: 11, time: base + 2000, data: { callId: 'c4', name: 'document_render', arguments: '{}' } },
    { type: 'assistant/message', seq: 12, time: base + 2100, data: { message: { content: [{ type: 'text', text: '普通文档排版功能已使用；预置 Nday 扩散验证模块未调用。' }] } } },
  ]
  writeFrames(events)
  const transcript = readTranscriptSummary(transcriptPath, { claims: [
    { id: 'claim-nday', text: '预置 Nday 扩散验证模块' },
    { id: 'claim-doc', text: '普通文档排版功能' },
  ] })
  assert.equal(transcript.frames, events.length)
  assert.equal(transcript.lines, events.length)
  assert.equal(transcript.decodeErrors + transcript.parseErrors + transcript.sequenceBreaks, 0)
  assert.equal(transcript.userMessages, 4)
  assert.equal(transcript.origins.auto, 1)
  assert.equal(transcript.origins.client, 1)
  assert.equal(transcript.origins.confirmedHuman, 1)
  assert.equal(transcript.origins.unknown, 1)
  assert.equal(transcript.callEvents, 3)
  assert.equal(transcript.resultEvents, 3)
  assert.equal(transcript.uniqueResultIds, 2)
  assert.equal(transcript.duplicateResultIds.length, 1)
  assert.equal(transcript.callsWithMultipleResults.length, 1)

  const rows = readTraceRows(dbPath, sessionId)
  assert.equal(rows.length, 7)
  const context = {
    scope: 's1',
    candidateBuild: 'fixture-build',
    candidateClientSha256: 'a'.repeat(64),
    versionObservations: [
      { version: '1.0', buildId: 'build-1', installedAt: '2026-03-01T00:00:00Z' },
      { version: '1.1', buildId: 'build-2', installedAt: '2026-03-01T00:00:01.700Z' },
    ],
    snapshot: {
      oldPrefixBytes: 100,
      oldPrefixSha256: sha(fs.readFileSync(transcriptPath).subarray(0, 100)),
      oldEventCount: events.length - 2,
      oldCallCount: 2,
      cutoff: '2026-03-01T00:00:03Z',
    },
    claims: [
      { id: 'claim-nday', text: '预置 Nday 扩散验证模块', capability: 'saker_test_module' },
      { id: 'claim-doc', text: '普通文档排版功能', capability: 'document_render', evidenceCallIds: ['c4'] },
    ],
    categoryMapping: [
      { name: 'pwsh', tools: ['pwsh'] }, { name: 'fetch', tools: ['fetch'] },
      { name: 'document_render', tools: ['document_render'] },
      { name: 'zero-1', tools: ['zero-1'] }, { name: 'zero-2', tools: ['zero-2'] },
      { name: 'zero-3', tools: ['zero-3'] }, { name: 'zero-4', tools: ['zero-4'] },
      { name: 'zero-5', tools: ['zero-5'] }, { name: 'zero-6', tools: ['zero-6'] },
      { name: 'zero-7', tools: ['zero-7'] }, { name: 'zero-8', tools: ['zero-8'] },
      { name: 'zero-9', tools: ['zero-9'] }, { name: 'zero-10', tools: ['zero-10'] },
    ],
    corrections: [
      { id: 'corr-1', claim: '旧说法', original: '5', corrected: '2', reason: '按唯一调用核对', source: 'fixture' },
      { id: 'corr-1', claim: '旧说法', original: '5', corrected: '2', reason: '重复输入', source: 'fixture' },
    ],
  }
  const audit = auditTraceSession({ dbPath, transcriptPath, sessionId, context })
  assert.equal(audit.summary.rawRows, 7)
  assert.equal(audit.summary.uniqueCalls, 2)
  assert.equal(audit.summary.terminalCalls, 1)
  assert.equal(audit.summary.runningCalls, 1)
  assert.equal(audit.summary.messageRows, 5)
  assert.equal(audit.summary.calls.successRate, 100)
  assert.equal(audit.summary.messages.auto, 2)
  assert.equal(audit.summary.messages.client, 1)
  assert.equal(audit.summary.messages.confirmedHuman, 1)
  assert.equal(audit.summary.messages.unknown, 1)
  assert.equal(audit.summary.results.events, 3)
  assert.equal(audit.summary.results.uniqueIds, 2)
  assert.equal(audit.summary.results.duplicateIds.length, 1)
  assert.equal(audit.summary.results.callsWithMultipleResults.length, 1)
  assert.equal(audit.summary.results.missingForCalls, 2)
  assert.equal(audit.summary.results.orphanForCalls, 1)
  assert.equal(audit.summary.results.traceOnly.length, 0)
  assert.equal(audit.summary.results.sessionOnly.length, 1)
  assert.equal(audit.summary.results.toolNameMismatch, 0)
  assert.equal(audit.summary.versions.segments.length, 2)
  assert.equal(audit.summary.versions.segments.reduce((sum, segment) => sum + segment.calls, 0), 3)
  assert.equal(audit.summary.versions.singleBuild, null)
  assert.equal(audit.summary.claims.find(claim => claim.id === 'claim-nday').status, 'unproven')
  assert.equal(audit.summary.claims.find(claim => claim.id === 'claim-doc').status, 'contributed')
  assert.equal(audit.summary.categories.listedTotal, 2)
  assert.equal(audit.summary.categories.otherTotal, 0)
  assert.equal(audit.summary.snapshot.oldPrefixMatches, true)
  assert.equal(audit.summary.snapshot.appendedEvents, 2)
  assert.equal(audit.summary.snapshot.appendedCalls, 1)
  assert.equal(audit.summary.corrections.length, 1)
  assert.equal(audit.projection.rows, 7)
  assert.equal(audit.projection.uniqueCalls, 2)
  assert.equal(audit.projection.confirmedHumanCount, 1)
  assert.equal(audit.projection.attribution, 'confirmed')
  assert.equal(audit.projection.qualityClaim, 'not-assessed')
  assert(!JSON.stringify(audit).includes('SECRET-MARKER-123'))
  assert(!audit.markdown.includes('SECRET-MARKER-123'))
  assert.match(audit.markdown, /A01 记录与调用分母/)
  assert.match(audit.markdown, /A09 更正记录/)

  const stats = sessionStats(openStore(dbPath, { retentionDays: 3650 }), { sessionId })
  assert.equal(stats.calls, 1)
  assert.equal(stats.messageMarkers, 5)
  assert.equal(stats.autoMessages, 2)
  assert.equal(stats.clientMessages, 1)
  assert.equal(stats.confirmedHumanCount, 1)
  assert.equal(stats.unknownMessages, 1)
  assert.equal(stats.interventions, 4)
  assert.equal(classifyMessageSource({ id: 'saker-auto-1', source: { kind: 'user' } }), 'auto')
  assert.equal(classifyMessageSource({ id: '11111111-1111-4111-8111-111111111111', source: { kind: 'user', rpcId: 'x' } }), 'client')
  assert.equal(classifyMessageSource({ id: 'x', source: { confirmedHuman: true } }), 'confirmed-human')
  assert.equal(classifyMessageSource({ id: 'mystery', source: { kind: 'user' } }), 'unknown')

  // A trace-only audit must not pretend the missing transcript is complete.
  const traceOnly = buildTraceAudit({ rows, transcript: null, sessionId, context: { ...context, claims: [] } })
  assert.equal(traceOnly.summary.results.available, false)
  assert.equal(traceOnly.scope.completeness, 'trace-only')
  assert.equal(traceOnly.projection.resultEvents, null)
  assert.equal(traceOnly.projection.uniqueResultIds, null)

  const correctionStore = openStore(dbPath, { retentionDays: 3650 })
  const correctionInput = {
    id: 'corr-db', sessionId, claim: '旧摘要', original: '5000+', corrected: '2444',
    reason: '按唯一调用 ID 核对', source: 'fixture', evidence: 'session-counts.json',
    originalLocation: 'session-counts.json:12', version: 'v1',
    searchedSources: ['main-session', 'analysis-doc'], unverifiedChannels: ['other-chat'],
    verification: 'requires-check', requiresCheck: true,
  }
  const firstCorrection = recordCorrection(correctionStore, correctionInput)
  const secondCorrection = recordCorrection(correctionStore, correctionInput)
  assert.equal(firstCorrection.idempotent, false)
  assert.equal(secondCorrection.idempotent, true)
  assert.equal(firstCorrection.correction.originalLocation, 'session-counts.json:12')
  assert.equal(firstCorrection.correction.version, 'v1')
  assert.deepEqual(firstCorrection.correction.searchedSources, ['main-session', 'analysis-doc'])
  assert.deepEqual(firstCorrection.correction.unverifiedChannels, ['other-chat'])
  assert.equal(firstCorrection.correction.requiresCheck, true)
  assert.throws(() => recordCorrection(correctionStore, { ...correctionInput, originalLocation: 'other.md:99' }), /different content/)
  assert.equal(listCorrections(correctionStore, sessionId).length, 1)
  correctionStore.close()
  const reopenedCorrectionStore = openStore(dbPath, { retentionDays: 3650 })
  const persistedCorrection = listCorrections(reopenedCorrectionStore, sessionId)[0]
  assert.equal(persistedCorrection.originalLocation, 'session-counts.json:12')
  assert.equal(persistedCorrection.version, 'v1')
  assert.equal(persistedCorrection.originalValue, '5000+')
  assert.equal(persistedCorrection.correctedValue, '2444')
  assert.deepEqual(persistedCorrection.searchedSources, ['main-session', 'analysis-doc'])
  assert.deepEqual(persistedCorrection.unverifiedChannels, ['other-chat'])
  assert.equal(persistedCorrection.requiresCheck, true)
  reopenedCorrectionStore.close()
  const auditWithStoredCorrection = auditTraceSession({
    dbPath, transcriptPath, sessionId, context: { ...context, corrections: [] },
  })
  const storedAuditCorrection = auditWithStoredCorrection.summary.corrections.find(item => item.id === 'corr-db')
  assert(storedAuditCorrection)
  assert.equal(storedAuditCorrection.originalLocation, 'session-counts.json:12')
  assert.equal(storedAuditCorrection.version, 'v1')
  assert.deepEqual(storedAuditCorrection.unverifiedChannels, ['other-chat'])
  assert.equal(storedAuditCorrection.requiresCheck, true)

  // A03: unique call identity across sessions and duplicate-row deduplication.
  const crossSessionRows = [
    { id: 'sa:shared', session_id: 'sa', tool: 'pwsh', outcome: 'ok', record_type: 'call', created_at: '2026-03-01 00:00:01' },
    { id: 'sb:shared', session_id: 'sb', tool: 'fetch', outcome: 'error', record_type: 'call', created_at: '2026-03-01 00:00:02' },
  ]
  const crossSessionAudit = buildTraceAudit({ rows: crossSessionRows, sessionId: '' })
  assert.equal(crossSessionAudit.summary.uniqueCalls, 2)
  assert.equal(crossSessionAudit.summary.terminalCalls, 2)
  assert.equal(crossSessionAudit.summary.calls.ok, 1)
  assert.equal(crossSessionAudit.summary.calls.error, 1)
  const duplicateRows = [
    { id: 's1:dup', session_id: 's1', tool: 'pwsh', outcome: 'ok', record_type: 'call', created_at: '2026-03-01 00:00:01' },
    { id: 's1:dup', session_id: 's1', tool: 'pwsh', outcome: 'error', record_type: 'call', created_at: '2026-03-01 00:00:02' },
  ]
  const duplicateRowsAudit = buildTraceAudit({ rows: duplicateRows, sessionId: 's1' })
  assert.equal(duplicateRowsAudit.summary.uniqueCalls, 1)
  assert.equal(duplicateRowsAudit.summary.calls.ok, 0)
  assert.equal(duplicateRowsAudit.summary.calls.error, 1)
  const mixedScopeAudit = buildTraceAudit({ rows: crossSessionRows, transcript, sessionId: '' })
  assert.equal(mixedScopeAudit.summary.results.scopeAmbiguous, true)
  assert.equal(mixedScopeAudit.summary.results.comparable, false)

  // A04: parallel instances are ambiguous unless the call carries an instance id.
  const parallelObservations = [
    { version: '1.0', buildId: 'build-a', installedAt: '2026-03-01T00:00:00Z', instanceId: 'ia' },
    { version: '2.0', buildId: 'build-b', installedAt: '2026-03-01T00:00:00Z', instanceId: 'ib' },
    { version: '1.0', buildId: 'missing-time', instanceId: 'ia' },
  ]
  const ambiguousVersionAudit = buildTraceAudit({
    rows: [], transcript, sessionId, context: { versionObservations: parallelObservations },
  })
  assert.equal(ambiguousVersionAudit.summary.versions.segments.length, 0)
  assert.equal(ambiguousVersionAudit.summary.versions.unknownCalls, 3)
  assert.equal(ambiguousVersionAudit.summary.versions.ambiguousCalls, 3)
  assert.equal(ambiguousVersionAudit.summary.versions.ignoredObservations, 1)
  const instanceTranscript = {
    ...transcript,
    calls: [
      { id: 'c1', name: 'pwsh', time: base + 1500, instanceId: 'ia' },
      { id: 'c2', name: 'fetch', time: base + 1800, instanceId: 'ib' },
    ],
  }
  const instanceVersionAudit = buildTraceAudit({
    rows: [], transcript: instanceTranscript, sessionId, context: { versionObservations: parallelObservations.slice(0, 2) },
  })
  assert.equal(instanceVersionAudit.summary.versions.segments.length, 2)
  assert.equal(instanceVersionAudit.summary.versions.unknownCalls, 0)
  assert.equal(instanceVersionAudit.summary.versions.ambiguousCalls, 0)
  const metadataObservations = [
    {
      version: '1.0', buildId: 'build-a', installedAt: '2026-03-01T00:00:00Z', instanceId: 'ia',
      hostVersion: '0.3.0-rc.4', pluginVersion: '1.4.120', clientSha256: 'c'.repeat(64),
      observedAt: '2026-03-01T00:00:01Z',
    },
    { version: '9.9', buildId: 'future', installedAt: '2026-03-01T00:05:00Z', instanceId: 'ia' },
    { version: 'bad', buildId: 'bad', instanceId: 'ia' },
  ]
  const metadataVersionAudit = buildTraceAudit({
    rows: [], transcript, sessionId, context: { versionObservations: metadataObservations },
  })
  assert.equal(metadataVersionAudit.summary.versions.segments.length, 1)
  const metadataSegment = metadataVersionAudit.summary.versions.segments[0]
  assert.equal(metadataSegment.calls, 3)
  assert.equal(metadataSegment.instanceId, 'ia')
  assert.equal(metadataSegment.hostVersion, '0.3.0-rc.4')
  assert.equal(metadataSegment.pluginVersion, '1.4.120')
  assert.equal(metadataSegment.clientSha256, 'c'.repeat(64))
  assert.equal(metadataSegment.observedAt, '2026-03-01T00:00:01.000Z')
  assert.equal(metadataVersionAudit.summary.versions.ignoredObservations, 1)
  assert.equal(metadataVersionAudit.summary.versions.unknownCalls, 0)
  assert.match(ambiguousVersionAudit.markdown, /并行实例歧义：3 次/)
  assert.match(metadataVersionAudit.markdown, /实例 ia/)
  assert.match(metadataVersionAudit.markdown, /宿主 0\.3\.0-rc\.4/)

  // A05: claim provenance, adoption, evidence timing and expiry gate attribution.
  const metadataClaims = [
    { id: 'doc-ok', text: '普通文档排版功能', evidenceCallIds: ['c4'], author: 'alice', generatedAt: '2026-03-01T00:00:03Z', reviewedBy: 'bob', adopted: true },
    { id: 'doc-not-adopted', text: '普通文档排版功能', evidenceCallIds: ['c4'], adopted: false },
    { id: 'doc-late', text: '普通文档排版功能', evidenceCallIds: ['c4'], generatedAt: '2026-03-01T00:00:01Z' },
    { id: 'doc-expired', text: '普通文档排版功能', evidenceCallIds: ['c4'], expiresAt: '2026-03-01T00:00:01Z' },
    { id: 'doc-other', text: '普通文档排版功能', evidenceCallIds: ['c4'], sessionId: 'other-session' },
    { id: 'doc-mention', text: '普通文档排版功能', evidenceCallIds: ['c4'], sourceKind: 'document-mention' },
  ]
  const metadataTranscript = readTranscriptSummary(transcriptPath, { claims: metadataClaims })
  const metadataClaimAudit = buildTraceAudit({
    rows, transcript: metadataTranscript, sessionId,
    context: { claims: metadataClaims, asOf: '2026-03-01T00:00:05Z' },
  })
  const claimById = id => metadataClaimAudit.summary.claims.find(item => item.id === id)
  const claimOk = claimById('doc-ok')
  assert.equal(claimOk.status, 'contributed')
  assert.equal(claimOk.author, 'alice')
  assert.equal(claimOk.reviewedBy, 'bob')
  assert.equal(claimOk.adopted, true)
  assert.equal(claimOk.evidenceAt, '2026-03-01T00:00:02.000Z')
  assert.equal(claimOk.evidenceAfterReport, false)
  assert.equal(claimOk.expired, false)
  const claimNotAdopted = claimById('doc-not-adopted')
  assert.equal(claimNotAdopted.status, 'unproven')
  assert.equal(claimNotAdopted.adopted, false)
  assert(claimNotAdopted.reasons.includes('not-adopted'))
  const claimLate = claimById('doc-late')
  assert.equal(claimLate.status, 'unproven')
  assert.equal(claimLate.evidenceAfterReport, true)
  assert(claimLate.reasons.includes('evidence-after-report'))
  const claimExpired = claimById('doc-expired')
  assert.equal(claimExpired.status, 'unproven')
  assert.equal(claimExpired.expired, true)
  assert(claimExpired.reasons.includes('evidence-expired'))
  const claimOther = claimById('doc-other')
  assert.equal(claimOther.status, 'unproven')
  assert.equal(claimOther.otherSession, true)
  assert(claimOther.reasons.includes('other-session'))
  const claimMention = claimById('doc-mention')
  assert.equal(claimMention.status, 'unproven')
  assert.equal(claimMention.documentMentionOnly, true)
  assert(claimMention.reasons.includes('document-mention-only'))
  assert.match(metadataClaimAudit.markdown, /作者 alice/)
  assert.match(metadataClaimAudit.markdown, /未采用/)
  assert.match(metadataClaimAudit.markdown, /证据晚于报告生成/)

  // A06: report counts keep units separate and never invent zero.
  const reportCountsAudit = buildTraceAudit({
    rows, transcript, sessionId,
    context: {
      reportCounts: {
        units: 2, instances: 2, attachments: 3, distinctFindings: 1,
        operations: 15, mergedIssues: 1, reviewedConclusions: 'bad', rawRecords: -1,
      },
    },
  })
  const counts = reportCountsAudit.summary.reportCounts
  assert.equal(counts.units.value, 2)
  assert.equal(counts.units.source, 'report-self-reported')
  assert.equal(counts.units.verified, false)
  assert.equal(counts.attachments.value, 3)
  assert.equal(counts.distinctFindings.value, 1)
  assert.equal(counts.reviewedConclusions.value, null)
  assert.equal(counts.reviewedConclusions.source, 'unknown')
  assert.equal(counts.rawRecords.value, null)
  assert.equal(reportCountsAudit.units.mergedIssues.value, 1)
  assert.equal(reportCountsAudit.units.reviewedConclusions.value, null)
  assert.match(reportCountsAudit.markdown, /报告自述数字/)
  assert.match(reportCountsAudit.markdown, /单位数：2 个/)
  assert.match(reportCountsAudit.markdown, /附件份数：3 份/)

  // A07: frozen prefix, window comparability, timezone normalization and retention flags.
  const fullTranscriptBytes = fs.readFileSync(transcriptPath)
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const magicPositions = []
  for (let cursor = 0; (cursor = fullTranscriptBytes.indexOf(magic, cursor)) >= 0; cursor += 4) magicPositions.push(cursor)
  const completePrefixBytes = magicPositions[4]
  const prefixComplete = readTranscriptSummary(transcriptPath, { maxBytes: completePrefixBytes })
  assert.equal(prefixComplete.prefixMode, 'frozen-prefix')
  assert.equal(prefixComplete.bytes, completePrefixBytes)
  assert.equal(prefixComplete.prefixBytes, completePrefixBytes)
  assert.equal(prefixComplete.sourceTotalBytes, fullTranscriptBytes.length)
  assert.equal(prefixComplete.frames, 4)
  assert.equal(prefixComplete.decodeErrors, 0)
  const prefixAudit = buildTraceAudit({ rows, transcript: prefixComplete, sessionId })
  assert.equal(prefixAudit.summary.snapshot.prefixMode, 'frozen-prefix')
  assert.equal(prefixAudit.summary.snapshot.bytes, completePrefixBytes)
  assert.equal(prefixAudit.summary.snapshot.sourceTotalBytes, fullTranscriptBytes.length)
  assert.equal(prefixAudit.scope.completeness, 'complete')
  const truncatedPrefix = readTranscriptSummary(transcriptPath, { maxBytes: completePrefixBytes + 5 })
  assert.equal(truncatedPrefix.prefixMode, 'frozen-prefix')
  assert.equal(truncatedPrefix.bytes, completePrefixBytes + 5)
  assert(truncatedPrefix.decodeErrors > 0)
  const truncatedPrefixAudit = buildTraceAudit({ rows, transcript: truncatedPrefix, sessionId })
  assert.equal(truncatedPrefixAudit.scope.completeness, 'partial')
  assert(truncatedPrefixAudit.summary.snapshot.issues.includes('transcript-partial'))
  const tinyPrefix = readTranscriptSummary(transcriptPath, { maxBytes: 2 })
  assert.equal(tinyPrefix.bytes, 2)
  assert(tinyPrefix.decodeErrors > 0)
  const prefixSessionAudit = auditTraceSession({
    dbPath, transcriptPath, sessionId,
    context: { claims: [], snapshot: { prefixBytes: completePrefixBytes } },
  })
  assert.equal(prefixSessionAudit.summary.snapshot.prefixMode, 'frozen-prefix')
  assert.equal(prefixSessionAudit.summary.snapshot.bytes, completePrefixBytes)
  assert.equal(prefixSessionAudit.summary.snapshot.sourceTotalBytes, fullTranscriptBytes.length)
  const windowAudit = buildTraceAudit({
    rows, transcript, sessionId,
    context: {
      snapshot: {
        oldPrefixBytes: 100,
        oldPrefixSha256: sha(fullTranscriptBytes.subarray(0, 100)),
        oldEventCount: events.length - 2,
        oldCallCount: 2,
        oldTurnCount: 0,
        windowStart: '2026-03-01T00:00:01Z',
        windowEnd: '2026-03-01T00:00:03Z',
        previousWindowStart: '2026-03-01T08:00:01+08:00',
        previousWindowEnd: '2026-03-01T08:00:03+08:00',
        retention: { rotated: true, compressed: true },
      },
    },
  })
  assert.equal(windowAudit.summary.snapshot.appendedBytes, fullTranscriptBytes.length - 100)
  assert.equal(windowAudit.summary.snapshot.appendedEvents, 2)
  assert.equal(windowAudit.summary.snapshot.appendedCalls, 1)
  assert.equal(windowAudit.summary.snapshot.appendedTurns, transcript.turns)
  assert.equal(windowAudit.summary.snapshot.window.comparable, true)
  assert.equal(windowAudit.summary.snapshot.window.startAt, '2026-03-01T00:00:01.000Z')
  assert.equal(windowAudit.summary.snapshot.window.startBeijing, '2026-03-01T08:00:01.000+08:00')
  assert(windowAudit.summary.snapshot.window.notices.includes('timezone-normalized-to-utc-and-beijing'))
  assert.equal(windowAudit.summary.snapshot.window.timezoneNormalized, true)
  assert.match(windowAudit.markdown, /窗口提示：timezone-normalized-to-utc-and-beijing/)
  assert(!windowAudit.summary.snapshot.window.issues.includes('different-time-window'))
  assert.equal(windowAudit.summary.snapshot.retention.rotated, true)
  assert.equal(windowAudit.summary.snapshot.retention.compressed, true)
  const equalWindowAudit = buildTraceAudit({
    rows, transcript, sessionId,
    context: { snapshot: { windowStart: '2026-03-01T00:00:01Z', windowEnd: '2026-03-01T00:00:01Z' } },
  })
  assert.equal(equalWindowAudit.summary.snapshot.window.comparable, false)
  assert(equalWindowAudit.summary.snapshot.window.issues.includes('equal-window-endpoints'))
  assert.equal(equalWindowAudit.scope.completeness, 'partial')
  const differentWindowAudit = buildTraceAudit({
    rows, transcript, sessionId,
    context: { snapshot: {
      windowStart: '2026-03-01T00:00:01Z', windowEnd: '2026-03-01T00:00:03Z',
      previousWindowStart: '2026-03-01T00:00:02Z', previousWindowEnd: '2026-03-01T00:00:04Z',
    } },
  })
  assert.equal(differentWindowAudit.summary.snapshot.window.comparable, false)
  assert(differentWindowAudit.summary.snapshot.window.issues.includes('different-time-window'))
  const retentionAudit = buildTraceAudit({
    rows, transcript, sessionId,
    context: { snapshot: { retentionExpired: true, truncated: true } },
  })
  assert.equal(retentionAudit.summary.snapshot.retention.expired, true)
  assert.equal(retentionAudit.summary.snapshot.retention.truncated, true)
  assert(retentionAudit.summary.snapshot.issues.includes('retention-expired'))
  assert(retentionAudit.summary.snapshot.issues.includes('snapshot-truncated'))
  assert.equal(retentionAudit.scope.completeness, 'partial')
  assert.match(retentionAudit.markdown, /保留\/轮转/)

  // A09: correction metadata and first-write-wins conflict handling.
  const correctionMetadataAudit = buildTraceAudit({
    rows, transcript, sessionId,
    context: { corrections: [
      {
        id: 'corr-meta', claim: '旧摘要', original: '5000+', corrected: '2444', reason: '核对唯一调用',
        source: 'analysis-report', originalLocation: 'report.md:42', version: 'v1',
        originalValue: '5000+', correctedValue: '2444',
        searchedSources: ['main-session', 'analysis-doc'], unverifiedChannels: ['other-chat'],
        requiresCheck: true,
      },
      { id: 'corr-meta', claim: '旧摘要', original: '9999', corrected: '1', reason: '冲突内容', source: 'analysis-report' },
      { id: 'corr-relay', claim: '转述版本', original: 'v0.9.118', corrected: 'v0.9.115', reason: '仅单次转述', source: '转述记录', version: 'v1' },
    ] },
  })
  assert.equal(correctionMetadataAudit.summary.corrections.length, 2)
  const correctionMeta = correctionMetadataAudit.summary.corrections.find(item => item.id === 'corr-meta')
  assert.equal(correctionMeta.status, 'requires-check')
  assert.equal(correctionMeta.requiresCheck, true)
  assert.equal(correctionMeta.verification, 'requires-check')
  assert.equal(correctionMeta.originalLocation, 'report.md:42')
  assert.equal(correctionMeta.version, 'v1')
  assert.equal(correctionMeta.originalValue, '5000+')
  assert.equal(correctionMeta.correctedValue, '2444')
  assert.deepEqual(correctionMeta.searchedSources, ['main-session', 'analysis-doc'])
  assert.deepEqual(correctionMeta.unverifiedChannels, ['other-chat'])
  assert.equal(correctionMeta.corrected, '2444')
  const correctionRelay = correctionMetadataAudit.summary.corrections.find(item => item.id === 'corr-relay')
  assert.equal(correctionRelay.requiresCheck, true)
  assert.equal(correctionRelay.status, 'requires-check')
  assert.match(correctionMetadataAudit.markdown, /report\.md:42/)
  assert.match(correctionMetadataAudit.markdown, /other-chat/)
  assert.match(correctionMetadataAudit.markdown, /状态 待核/)

  // A02 negative: contradictory or incomplete source metadata must stay unknown,
  // never be promoted to client, auto, or confirmed human.
  const metadataCounterexamples = [
    { id: 'legacy-message-7', expected: 'unknown' },
    { id: 'mystery-message-1', source: { kind: 'user' }, expected: 'unknown' },
    { id: 'mystery-message-2', source: { rpcId: 'rpc-only' }, expected: 'unknown' },
    { id: 'saker-auto-1', source: { kind: 'user', rpcId: 'rpc-1' }, expected: 'unknown' },
    { id: 'mystery-message-3', source: { kind: 'tool', confirmedHuman: true }, expected: 'unknown' },
    { id: '22222222-2222-4222-8222-222222222222', source: { kind: 'assistant' }, expected: 'unknown' },
  ]
  for (const fixture of metadataCounterexamples) {
    assert.equal(classifyMessageSource(fixture), fixture.expected,
      `contradictory source metadata misclassified for ${fixture.id}`)
  }
  const metadataPath = join(root, 'metadata-counterexamples.v4.jsonl.zstd')
  fs.writeFileSync(metadataPath, Buffer.concat(metadataCounterexamples.map((fixture, index) =>
    zlib.zstdCompressSync(Buffer.from(JSON.stringify({
      type: 'user/message', seq: index + 1, time: base + 3000 + index,
      data: { id: fixture.id, ...(fixture.source ? { source: fixture.source } : {}),
        content: [{ type: 'text', text: fixture.id }] },
    }) + '\n')))))
  const metadataSummary = readTranscriptSummary(metadataPath)
  assert.equal(metadataSummary.origins.confirmedHuman, 0)
  assert.equal(metadataSummary.origins.client, 0)
  assert.equal(metadataSummary.origins.auto, 0)
  assert.equal(metadataSummary.origins.unknown, metadataCounterexamples.length)

  // A03 negative: duplicate result IDs only conflict when their payload differs.
  const resultBase = Date.parse('2026-12-27T18:00:00Z')
  const resultCallEvents = [
    { type: 'session', version: 4, id: 'conflict-s1', createdAt: resultBase, cwd: 'fixture', agentPreset: 'pentest' },
    { type: 'tool/call', seq: 1, time: resultBase + 1000, data: { callId: 'c-conflict', name: 'fetch', arguments: '{}' } },
  ]
  const resultEvent = (seq, text) => ({
    type: 'tool/result', seq, time: resultBase + 1000 + seq * 100,
    data: { message: { id: 'result-same', source: { kind: 'tool', callId: 'c-conflict' },
      toolCallId: 'c-conflict', content: [{ type: 'text', text }] } },
  })
  const conflictPath = join(root, 'conflict-results.v4.jsonl.zstd')
  const identicalPath = join(root, 'identical-results.v4.jsonl.zstd')
  fs.writeFileSync(conflictPath, Buffer.concat([...resultCallEvents,
    resultEvent(2, 'RESULT-CONTENT-A'), resultEvent(3, 'RESULT-CONTENT-B')]
    .map(event => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))))
  fs.writeFileSync(identicalPath, Buffer.concat([...resultCallEvents,
    resultEvent(2, 'SAME-CONTENT'), resultEvent(3, 'SAME-CONTENT')]
    .map(event => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))))
  const conflictTranscript = readTranscriptSummary(conflictPath)
  assert.equal(conflictTranscript.duplicateResultIds.length, 1)
  assert.equal(conflictTranscript.resultConflicts.length, 1,
    'same result ID with different payload must be reported as one conflict')
  assert.equal(conflictTranscript.resultConflictCount, 1)
  const identicalTranscript = readTranscriptSummary(identicalPath)
  assert.equal(identicalTranscript.duplicateResultIds.length, 1)
  assert.equal(identicalTranscript.resultConflicts.length, 0)
  assert.equal(identicalTranscript.resultConflictCount, 0)
  const conflictAudit = buildTraceAudit({
    rows: [], transcript: conflictTranscript, sessionId: 'conflict-s1',
  })
  assert.equal(conflictAudit.summary.results.conflictCount, 1)
  assert.match(conflictAudit.markdown, /结果冲突：1/)
  assert(!conflictAudit.markdown.includes('RESULT-CONTENT-A'))
  assert(!conflictAudit.markdown.includes('RESULT-CONTENT-B'))

  const auditSource = fs.readFileSync(new URL('../plugins/dsh-trace-vault/lib/audit.js', import.meta.url))
  const auditCopy = fs.readFileSync(new URL('../plugins/dsh-redteam-results/lib/trace-audit.js', import.meta.url))
  assert.equal(sha(auditSource), sha(auditCopy), 'the two packaged audit modules must stay byte-identical')

  const sessionDir = join(root, 'sessions', 'workspace', sessionId)
  fs.mkdirSync(sessionDir, { recursive: true })
  fs.copyFileSync(transcriptPath, join(sessionDir, 'session.v4.jsonl.zstd'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const { dispatch } = await import('../plugins/dsh-redteam-results/lib/index.js')
    const { openStore: openRedteamStore } = await import('../plugins/dsh-redteam-results/lib/store.js')
    const redteamStore = openRedteamStore(':memory:')
    const ctx = {
      sessions: { get: id => id === sessionId ? { id, header: { agentPreset: 'pentest' } } : undefined },
      tools: { guard() {} }, web: {},
    }
    const apiAudit = await dispatch(ctx, redteamStore, 'trace.audit', {
      sessionId, dbPath, context: { ...context, candidateClientSha256: '' },
    })
    assert.equal(apiAudit.ok, true)
    assert.equal(apiAudit.audit.projection.rows, 7)
    assert.equal(apiAudit.audit.projection.uniqueCalls, 2)
    assert.equal(apiAudit.audit.summary.snapshot.sha256, sha(fs.readFileSync(transcriptPath)))
    const exportedAudit = await dispatch(ctx, redteamStore, 'trace.audit-export', {
      sessionId, dbPath, context: { ...context, candidateClientSha256: '' },
    })
    assert.equal(exportedAudit.ok, true)
    assert.equal(exportedAudit.text, apiAudit.audit.markdown)
    assert.equal(exportedAudit.projection.rows, 7)
    assert(!exportedAudit.text.includes('SECRET-MARKER-123'))
    redteamStore.close()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
} finally {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* Windows handle cleanup */ }
}

console.log(failed ? failed + ' trace audit checks failed' : 'ok   trace audit checks passed')
process.exitCode = failed ? 1 : 0
