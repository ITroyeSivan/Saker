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
  const firstCorrection = recordCorrection(correctionStore, {
    id: 'corr-db', sessionId, claim: '旧摘要', original: '5000+', corrected: '2444',
    reason: '按唯一调用 ID 核对', source: 'fixture', evidence: 'session-counts.json',
  })
  const secondCorrection = recordCorrection(correctionStore, {
    id: 'corr-db', sessionId, claim: '旧摘要', original: '5000+', corrected: '2444',
    reason: '按唯一调用 ID 核对', source: 'fixture', evidence: 'session-counts.json',
  })
  assert.equal(firstCorrection.idempotent, false)
  assert.equal(secondCorrection.idempotent, true)
  assert.equal(listCorrections(correctionStore, sessionId).length, 1)
  correctionStore.close()
  const auditWithStoredCorrection = auditTraceSession({
    dbPath, transcriptPath, sessionId, context: { ...context, corrections: [] },
  })
  assert(auditWithStoredCorrection.summary.corrections.some(item => item.id === 'corr-db'))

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
