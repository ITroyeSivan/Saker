import assert from 'node:assert/strict'
import fs from 'node:fs'
import zlib from 'node:zlib'
import { join } from 'node:path'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { testTempRoot } from './lib/test-temp-root.mjs'
import {
  buildSessionLedger,
  decodeTranscriptFrames,
  findSessionTranscript,
  loadSessionLedger,
} from '../plugins/dsh-redteam-results/lib/session-ledger.js'

const root = mkdtempSync(join(testTempRoot(import.meta.url), 'saker-session-ledger-'))
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log('ok   ' + name)
  } catch (error) {
    failed += 1
    console.log('FAIL ' + name + ': ' + (error.stack || error))
  }
}

function writeTranscript(home, sessionId, events, { corrupt = false } = {}) {
  const dir = join(home, 'sessions', 'workspace', sessionId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  if (corrupt) {
    fs.writeFileSync(file, Buffer.from('not-a-zstd-transcript'))
  } else {
    fs.writeFileSync(file, Buffer.concat(events.map(event =>
      zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))))
  }
  return file
}

try {
  const sessionId = 'session-ledger-fixture'
  const base = Date.parse('2026-03-01T15:30:00.000Z')
  const events = [
    { type: 'session', id: sessionId, createdAt: base, version: 4 },
    {
      type: 'user/message', seq: 1, time: base + 1000,
      data: {
        id: '11111111-1111-4111-8111-111111111111',
        source: { kind: 'user', rpcId: 'rpc-1' },
        content: [{ type: 'text', text: 'PRIVATE-MARKER-A' }],
      },
    },
    {
      type: 'user/message', seq: 2, time: base + 2000,
      data: {
        id: 'saker-auto-1',
        source: { kind: 'Saker 任务状态', form: 'notice' },
        content: [{ type: 'text', text: 'PRIVATE-MARKER-B' }],
      },
    },
    {
      type: 'user/message', seq: 3, time: base + 3000,
      data: {
        id: 'confirmed-1',
        source: { kind: 'user', confirmedHuman: true },
        content: [{ type: 'text', text: 'PRIVATE-MARKER-C' }],
      },
    },
    {
      type: 'user/message', seq: 4, time: base + 4000,
      data: {
        id: 'mystery-1',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'PRIVATE-MARKER-D' }],
      },
    },
    {
      type: 'tool/call', seq: 5, time: base + 5000,
      data: { callId: 'raw-call-a', name: 'pwsh', arguments: '{"secret":"PRIVATE-MARKER-E"}' },
    },
    {
      type: 'tool/call', seq: 6, time: base + 5500,
      data: { callId: 'raw-call-a', name: 'pwsh', arguments: '{}' },
    },
    {
      type: 'tool/result', seq: 7, time: base + 6000,
      data: {
        message: {
          id: 'result-a', source: { kind: 'tool', callId: 'raw-call-a' },
          content: [{ type: 'text', text: 'PRIVATE-MARKER-F' }],
        },
      },
    },
    {
      type: 'assistant/message', seq: 8, time: base + 7000,
      data: {
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 5 },
        message: { role: 'assistant', content: [{ type: 'text', text: 'PRIVATE-MARKER-G' }] },
      },
    },
    {
      type: 'assistant/message', seq: 9, time: base + 8000,
      data: {
        message: { role: 'assistant', content: [{ type: 'text', text: 'PRIVATE-MARKER-H' }] },
      },
    },
    {
      type: 'tool/call', seq: 10, time: Date.parse('2026-03-01T16:59:59.000Z'),
      data: { callId: 'raw-call-b', name: 'redteam_execution', arguments: '{}' },
    },
    {
      type: 'tool/result', seq: 11, time: Date.parse('2026-03-01T17:00:00.000Z'),
      data: {
        error: { code: 'ABORTED' },
        message: { id: 'result-b', source: { kind: 'tool', callId: 'raw-call-b' }, content: [] },
      },
    },
    {
      type: 'tool/call', seq: 12, time: Date.parse('2026-03-01T17:00:00.000Z'),
      data: { callId: 'raw-call-c', name: 'saker_browser', arguments: '{}' },
    },
    {
      type: 'tool/result', seq: 13, time: Date.parse('2026-03-01T17:00:01.000Z'),
      data: {
        isError: true,
        message: { id: 'result-c', source: { kind: 'tool', callId: 'raw-call-c' }, content: [] },
      },
    },
    {
      type: 'tool/call', seq: 14, time: Date.parse('2026-03-01T17:00:02.000Z'),
      data: { callId: 'raw-call-d', name: 'mcp_call', arguments: '{}' },
    },
    {
      type: 'user/message', seq: 15, time: Date.parse('2026-03-01T17:00:03.000Z'),
      data: {
        id: 'context-runtime-1', source: { kind: 'runtime-context', form: 'snapshot' },
        content: [{ type: 'text', text: 'PRIVATE-MARKER-CONTEXT-1' }],
      },
    },
    {
      type: 'user/message', seq: 16, time: Date.parse('2026-03-01T17:00:04.000Z'),
      data: {
        id: 'context-skill-1', source: { kind: 'skill-catalog', form: 'catalog' },
        content: [{ type: 'text', text: 'PRIVATE-MARKER-CONTEXT-2' }],
      },
    },
  ]
  const file = writeTranscript(root, sessionId, events)
  const decoded = decodeTranscriptFrames(file)
  assert.equal(decoded.events.length, events.length)
  assert.equal(decoded.frameErrors, 0)
  assert.equal(decoded.parseErrors, 0)

  const ledger = buildSessionLedger({
    sessionId,
    events,
    transcript: decoded,
    timeZone: 'Asia/Shanghai',
    generatedAt: '2026-03-01T18:00:00.000Z',
  })
  assert.equal(ledger.summary.totalRecords, 8)
  assert.equal(ledger.summary.uniqueCalls, 4)
  assert.equal(ledger.summary.clientMarks, 1)
  assert.equal(ledger.summary.autoMessages, 1)
  assert.equal(ledger.summary.confirmedHumanMessages, 1)
  assert.equal(ledger.summary.unknownMessages, 1)
  assert.equal(ledger.summary.contextEvents, 2)
  assert.equal(ledger.summary.unclassifiedDelta, 2)
  assert.deepEqual(ledger.records.map(row => row.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(new Set(ledger.records.map(row => row.key)).size, ledger.records.length)
  assert.match(ledger.records[0].key, /^r[0-9a-f]{16}$/)
  assert.equal(ledger.records.find(row => row.tool === 'pwsh').status, 'ok')
  assert.equal(ledger.records.find(row => row.tool === 'redteam_execution').status, 'interrupted')
  assert.equal(ledger.records.find(row => row.tool === 'saker_browser').status, 'error')
  assert.equal(ledger.records.find(row => row.tool === 'mcp_call').status, 'pending')
  assert.equal(ledger.scope.timezone, 'Asia/Shanghai')
  assert.equal(ledger.scope.timezoneOffset, '+08:00')
  assert.equal(ledger.scope.completeness, 'complete')
  assert.equal(ledger.scope.inheritedEventCount, 0)
  assert.equal(ledger.scope.snapshotSha256, decoded.sha256)

  for (const hours of ['1', '3', '6']) {
    assert.equal(ledger.buckets[hours].reduce((sum, row) => sum + row.count, 0), ledger.summary.totalRecords)
  }
  assert.equal(ledger.buckets['1'].length, 48, 'continuous hourly buckets include quiet hours')
  assert(ledger.buckets['1'].some(row => row.count === 0), 'zero-record buckets are retained')
  assert.equal(ledger.minutes.reduce((sum, row) => sum + row.count, 0), ledger.summary.totalRecords)
  assert.equal(new Set(ledger.minutes.flatMap(row => row.recordKeys)).size, ledger.summary.totalRecords)
  const boundary = ledger.buckets['1'].filter(row => row.startAt === '2026-03-01T16:00:00.000Z'
    || row.startAt === '2026-03-01T17:00:00.000Z')
  assert.equal(boundary.length, 2)
  assert(boundary.every(row => row.count > 0))
  assert.equal(ledger.summary.peakHour?.count, Math.max(...ledger.buckets['1'].map(row => row.count)))
  assert.equal(ledger.dates.reduce((sum, row) => sum + row.count, 0), ledger.summary.totalRecords)

  assert.equal(ledger.usage.modelCalls, 2)
  assert.equal(ledger.usage.usageRows, 1)
  assert.equal(ledger.usage.unknownUsageCalls, 1)
  assert.equal(ledger.usage.complete, false)
  assert.equal(ledger.usage.inputTokens, null)
  assert.equal(ledger.usage.purposes.conversation.fields.inputTokens.knownSum, 100)
  assert.equal(ledger.usage.purposes.conversation.fields.outputTokens.knownSum, 20)
  assert.equal(ledger.usage.purposes.conversation.fields.cacheReadTokens.knownSum, 50)
  assert.equal(ledger.usage.purposes.conversation.fields.cacheWriteTokens.knownSum, 5)
  assert.equal(ledger.usage.purposes.conversation.missingFields.length, 4)
  assert.equal(ledger.usage.purposes.auxiliary.status, 'unavailable')
  assert.equal(ledger.usage.purposes.auxiliary.inputTokens, null)
  assert.equal(ledger.usage.fee.status, 'unknown')
  assert.equal(ledger.usage.fee.amount, null)

  const serialized = JSON.stringify(ledger)
  for (const marker of ['PRIVATE-MARKER', 'raw-call-a', 'context-runtime-1', '11111111-1111-4111-8111-111111111111']) {
    assert(!serialized.includes(marker), `ledger must not expose raw content or ids: ${marker}`)
  }

  const folded = buildSessionLedger({
    sessionId: 'folded-usage',
    timeZone: 'Asia/Shanghai',
    events: [
      {
        type: 'assistant/attempt', seq: 1, time: base,
        data: {
          turn: 1, step: 1,
          stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 20, cacheWriteTokens: 1 } } }],
        },
      },
      { type: 'assistant/message', seq: 2, time: base + 1, data: { turn: 1, step: 1, message: { role: 'assistant' } } },
      { type: 'llm/retry-started', seq: 3, time: base + 2, data: { turn: 1, step: 1 } },
      {
        type: 'assistant/attempt', seq: 4, time: base + 3,
        data: {
          turn: 1, step: 1,
          stream: [{ type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 11, outputTokens: 6, cacheReadTokens: 21, cacheWriteTokens: 2 } } }],
        },
      },
      { type: 'compaction/summary', seq: 5, time: base + 4, data: { usage: { inputTokens: 3, outputTokens: 4, cacheReadTokens: 5, cacheWriteTokens: 0 } } },
    ],
  })
  assert.equal(folded.usage.purposes.conversation.modelCalls, 2)
  assert.equal(folded.usage.purposes.conversation.inputTokens, 21)
  assert.equal(folded.usage.purposes.conversation.outputTokens, 11)
  assert.equal(folded.usage.purposes.conversation.cacheReadTokens, 41)
  assert.equal(folded.usage.purposes.conversation.cacheWriteTokens, 3)
  assert.equal(folded.usage.purposes.conversation.complete, true)
  assert.equal(folded.usage.purposes.compaction.modelCalls, 1)
  assert.equal(folded.usage.purposes.compaction.inputTokens, 3)
  assert.equal(folded.usage.purposes.compaction.complete, true)
  assert.equal(folded.usage.inputTokens, 24)
  assert.equal(folded.usage.outputTokens, 15)
  assert.equal(folded.usage.totalTokens, 88)
  assert.equal(folded.usage.complete, false, 'unknown auxiliary usage keeps the combined claim honest')
  assert.equal(folded.usage.status, 'partial')

  assert.equal(findSessionTranscript(root, sessionId), file)
  const loaded = loadSessionLedger({
    dshHome: root,
    sessionId,
    timeZone: 'Asia/Shanghai',
    now: () => new Date('2026-03-01T18:00:00.000Z'),
  })
  assert.equal(loaded.transcriptPath, file)
  assert.equal(loaded.ledger.summary.uniqueCalls, 4)

  assert.throws(
    () => loadSessionLedger({ dshHome: root, sessionId: 'missing-session', sessionBlank: false }),
    /当前会话记录不存在或不可读取/,
  )
  const empty = loadSessionLedger({
    dshHome: root,
    sessionId: 'empty-session',
    sessionBlank: true,
    timeZone: 'Asia/Shanghai',
    now: () => new Date('2026-03-01T18:00:00.000Z'),
  }).ledger
  assert.equal(empty.summary.totalRecords, 0)
  assert.equal(empty.scope.completeness, 'complete')
  assert.equal(empty.usage.modelCalls, 0)

  const corruptId = 'session-ledger-corrupt'
  writeTranscript(root, corruptId, [], { corrupt: true })
  assert.throws(
    () => loadSessionLedger({ dshHome: root, sessionId: corruptId, sessionBlank: false }),
    /无法解码/,
  )
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const { dispatch } = await import('../plugins/dsh-redteam-results/lib/index.js')
    const { openStore: openRedteamStore } = await import('../plugins/dsh-redteam-results/lib/store.js')
    const redteamStore = openRedteamStore(':memory:')
    const ctx = {
      sessions: {
        get(id) {
          if (id === sessionId) return { id, blank: false }
          if (id === 'empty-session') return { id, blank: true }
          return undefined
        },
      },
      sessionQuery: {
        async readSession(id) {
          if (id === sessionId) return { session: { id, blank: false }, inheritedEventCount: 0, events }
          if (id === 'empty-session') return { session: { id, blank: true }, inheritedEventCount: 0, events: [] }
          throw Object.assign(new Error('not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        },
      },
      tools: { guard() {} },
      web: {},
    }
    const answered = await dispatch(ctx, redteamStore, 'session.ledger', { sessionId, timeZone: 'Asia/Shanghai' })
    assert.equal(answered.ok, true)
    assert.equal(answered.ledger.sessionId, sessionId)
    assert.equal(answered.ledger.summary.totalRecords, 8)
    const emptyAnswered = await dispatch(ctx, redteamStore, 'session.ledger', { sessionId: 'empty-session' })
    assert.equal(emptyAnswered.ok, true)
    assert.equal(emptyAnswered.ledger.summary.totalRecords, 0)
    await assert.rejects(
      () => dispatch(ctx, redteamStore, 'session.ledger', { sessionId: 'not-accessible' }),
      /当前会话不存在或无权读取/,
    )
    redteamStore.close()
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
} finally {
  try {
    rmSync(root, { recursive: true, force: true })
  } catch { /* windows handle cleanup */ }
}

console.log(failed ? failed + ' session ledger checks failed' : 'ok   session ledger checks passed')
process.exitCode = failed ? 1 : 0
