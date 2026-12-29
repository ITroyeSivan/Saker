import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { normalizeContextUsage } from '../plugins/dsh-redteam-results/lib/workbench.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')
const css = fs.readFileSync(path.join(root, 'src', 'client', 'styles', 'workbench.css'), 'utf8')
const modeGroupSource = fs.readFileSync(path.join(root, 'plugins', 'dsh-mode-group', 'lib', 'client.js'), 'utf8')
const clientHelpers = runInNewContext(
  source.slice(source.indexOf('function tokenUsageView('), source.indexOf('function SakerOverviewV2('))
  + ';({ tokenUsageView: tokenUsageView, contextUsageView: contextUsageView })',
)
let failed = 0

async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.message) }
}

await test('目标页有四个页签，概览按新统计口径展示发现与 Token', () => {
  assert.match(source, /var SAKER_HOME_TABS_V2 = \[[\s\S]*id: "overview"[\s\S]*id: "projects"[\s\S]*id: "rounds"[\s\S]*id: "attention"/)
  assert.match(source, /useState\("overview"\), homeTab =/)
  assert.ok(source.includes('"data-saker-metric": metric.id'))
  assert.ok(source.includes('"data-saker-overview": "severity"'))
  assert.ok(source.includes('"data-saker-overview": "tokens"'))
  assert.ok(source.includes('"data-saker-overview": "recent"'))
  assert.ok(source.includes('"data-saker-overview": "priority"'))
  assert.ok(source.includes('"data-saker-overview": "runtime"'))
  assert.ok(source.includes('"宿主授权"'))
  assert.ok(source.includes('"本地正文"'))
  assert.ok(source.includes('"内网文本服务"'))
  assert.ok(source.includes('"可选联网内容"'))
  assert.ok(source.includes('summary.findingSeverities'))
  assert.ok(source.includes('summary.tokenUsage'))
  assert.ok(source.includes('className: "saker-ov-metrics"'))
  assert.ok(source.includes('function SakerOverviewSeveritySummary'))
  assert.ok(source.includes('className: "saker-ov-severity-summary"'))
  assert.ok(source.includes('reviewSummary: reviewSummary'))
  assert.ok(source.includes('saker-ov-tokenstack'))
  assert.ok(source.includes('"data-token-state": tokenStateCode'))
  assert.ok(source.includes('单次上下文'))
{
  const currentStart = source.indexOf('function SakerWorkbenchPage(props)')
  const pageSlice = currentStart >= 0 ? source.slice(currentStart, source.indexOf('function buildPageContent', currentStart)) : ''
  assert.match(pageSlice, /var resourceHttpSnapshotNoticeState = useState/, 'snapshot notice state must live inside SakerWorkbenchPage')
  assert.match(pageSlice, /var resourceHttpSnapshotRef = useRef/, 'snapshot ref must live inside SakerWorkbenchPage')
}
  assert.ok(source.includes('当前请求未提供容量信息'))
  assert.ok(source.includes('累计用量'))
  assert.ok(source.includes('saker-ov-table'))
  assert.ok(css.includes('.saker-wb-v2 .saker-ov-metric::after'))
  assert.ok(css.includes('.saker-wb-v2 .saker-ov-severity-summary'))
  assert.ok(source.includes('onOpenOriginal: function (row)'))
  assert.ok(source.includes('materialKind: "request"'))
  assert.ok(source.includes('data-saker-home-tab'))
  assert.ok(source.includes('var visibleHomeTabs = homeTab === "overview" ? null : homeTabs'))
  assert.ok(source.includes('onNavigate("resources");\n\t\t\t\t\t\tsetResourceTab("http");'))
  assert.ok(!source.includes('onNavigate("evidence");\n\t\t\t\t\t\tsetEvidenceTab("traffic");'),
    'overview HTTP metric must use the global records view')
})

await test('Token view keeps selected-day and range ledgers separate across all honest states', () => {
  const token = {
    available: true, settledTotalValid: true, settledUsageCount: 2, unknownCount: 0, unsettledCount: 0,
    scopeLabel: '当前范围', totals: { inputTokens: 2000, cacheReadTokens: 250, cacheWriteTokens: 0, outputTokens: 400, totalTokens: 2650 },
    days: [
      { date: '2026-12-15', available: true, settledCalls: 2, unknownCalls: 0, unsettledCalls: 0,
        settledTotalValid: true, inputTokens: 2000, cacheReadTokens: 250, cacheWriteTokens: 0, outputTokens: 400, totalTokens: 2650 },
      { date: '2026-12-14', available: false, settledCalls: 0, unknownCalls: 1, unsettledCalls: 0, settledTotalValid: false,
        inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 },
      { date: '2026-12-13', available: true, settledCalls: 1, unknownCalls: 1, unsettledCalls: 0, settledTotalValid: true,
        inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalTokens: 15 },
      { date: '2026-12-12', available: true, settledCalls: 1, unknownCalls: 0, unsettledCalls: 0, settledTotalValid: false,
        inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, totalTokens: -1 },
    ],
  }
  assert.deepEqual(
    [clientHelpers.tokenUsageView(token, '2026-12-15', false, '').stateCode,
      clientHelpers.tokenUsageView(token, '2026-12-15', false, '').total], ['settled', 2650],
    'the selected day must use that day\'s settled total',
  )
  assert.equal(clientHelpers.tokenUsageView(token, '2026-12-14', false, '').stateCode, 'incomplete',
    'unknown-only selected day must not be mislabeled as empty while range has settled records',
  )
  assert.equal(clientHelpers.tokenUsageView(token, '2026-12-14', false, '').total, null)
  assert.equal(clientHelpers.tokenUsageView(token, '2026-12-13', false, '').stateCode, 'partial')
  assert.equal(clientHelpers.tokenUsageView(token, '2026-12-13', false, '').total, 15)
  assert.equal(clientHelpers.tokenUsageView(token, '2026-12-12', false, '').stateCode, 'needs_review')
  assert.equal(clientHelpers.tokenUsageView(token, '2026-12-12', false, '').total, null)

  const zero = { days: [], totals: { totalTokens: 0 }, available: true, settledTotalValid: true,
    settledUsageCount: 0, unknownCount: 0, unsettledCount: 0, undatedCount: 2 }
  assert.equal(clientHelpers.tokenUsageView(zero, '', false, '').stateCode, 'empty')
  assert.equal(clientHelpers.tokenUsageView(zero, '', false, '').total, null)
  const contradictory = { ...zero, settledUsageCount: 0, totals: { totalTokens: 12 } }
  assert.equal(clientHelpers.tokenUsageView(contradictory, '', false, '').stateCode, 'needs_review',
    'zero settled count with a positive settled total must not look complete')
  assert.equal(clientHelpers.tokenUsageView(contradictory, '', false, '').total, null)
  assert.equal(clientHelpers.tokenUsageView({ ...zero, settledUsageCount: 1, settledTotalValid: false }, '', false, '').stateCode, 'needs_review')
  assert.equal(clientHelpers.tokenUsageView({ ...zero, unsettledCount: 2 }, '', false, '').stateCode, 'unsettled')
  assert.equal(clientHelpers.tokenUsageView({ ...zero, unknownCount: 1, unsettledCount: 2 }, '', false, '').stateCode, 'incomplete')
  assert.equal(clientHelpers.tokenUsageView({ ...zero, settledUsageCount: 1, unknownCount: 1, totals: { totalTokens: 12 }, settledTotalValid: true }, '', false, '').stateCode, 'partial')
  assert.equal(clientHelpers.tokenUsageView({ ...zero, settledUsageCount: 1, totals: { totalTokens: 12 }, settledTotalValid: true }, '', false, '').stateCode, 'settled')
  assert.equal(clientHelpers.tokenUsageView(token, '', true, '').stateCode, 'loading')
  assert.equal(clientHelpers.tokenUsageView(token, '', false, '读取失败').stateCode, 'error')
  assert.ok(source.includes('tokenLoading: dashboard.loading === true'))
  assert.ok(source.includes('tokenError: dashboard.data && dashboard.error ? dashboard.error : ""'))
  assert.ok(source.includes('onRetryTokens: refresh'))
  assert.ok(source.includes('props.onRetryTokens ? h("button"'))
})

await test('context capacity and compaction view is field-driven and reports invalid configurations', () => {
  const unknown = normalizeContextUsage(null)
  assert.equal(unknown.status, 'unknown')
  assert.equal(clientHelpers.contextUsageView(unknown).capacityText, '当前请求未提供容量信息')
  assert.equal(clientHelpers.contextUsageView(unknown).eventLabel, '未观测到压缩事件')

  const invalid = normalizeContextUsage({
    window: 128000, reservedCompletion: 49981, effectiveThreshold: 12483, retainTarget: 12483,
    policySource: 'host-policy', modelVersion: 'fixture-model', eventSource: 'host-compaction', reportedAt: '2026-12-15T12:00:00Z',
  })
  assert.equal(invalid.status, 'invalid')
  assert.equal(clientHelpers.contextUsageView(invalid).capacityText, '当前上下文配置无法计算有效保留空间')
  assert.match(clientHelpers.contextUsageView(invalid).detail, /fixture-model/)

  const event = { eventId: 'evt-1', requestId: 'req-1', outcome: 'completed', reportedAt: '2026-12-15T12:05:00Z' }
  const observed = normalizeContextUsage({
    window: 128000, reservedCompletion: 8192, effectiveThreshold: 54272, retainTarget: 19169,
    policySource: 'host-policy', modelVersion: 'fixture-model', eventSource: 'host-compaction', reportedAt: '2026-12-15T12:06:00Z',
    compactionEvents: [event, { ...event }],
  })
  assert.equal(observed.status, 'observed')
  assert.equal(observed.compaction.count, 1, 'duplicate compaction event ids must be deduplicated')
  const view = clientHelpers.contextUsageView(observed)
  assert.match(view.capacityText, /128,000/)
  assert.match(view.capacityText, /54,272/)
  assert.equal(view.eventLabel, '最近状态：完成')
  assert.match(view.detail, /事件来源 host-compaction/)
  assert.match(view.detail, /计数：完成 1 · 失败 0 · 取消 0 · 进行中 0 · 未确认 0/)
  assert.match(view.detail, /最近事件 2026-12-15T12:05:00Z/)
  const explicitInvalid = normalizeContextUsage({ valid: false, status: 'invalid', reason: 'synthetic' })
  assert.equal(explicitInvalid.status, 'invalid',
    'an explicit invalid status must win even when capacity fields are absent')
  const invalidTypes = normalizeContextUsage({
    window: 128000, reservedCompletion: false, effectiveThreshold: 54272, retainTarget: 19169, policySource: 'host-policy',
  })
  assert.equal(invalidTypes.status, 'incomplete', 'boolean and blank counts must not coerce to zero')
  const outsideWindow = normalizeContextUsage({
    window: 128000, reservedCompletion: 8192, effectiveThreshold: 140000, retainTarget: 19169, policySource: 'host-policy',
  })
  assert.equal(outsideWindow.status, 'invalid', 'a threshold outside available message budget must be invalid')
  const unrelated = normalizeContextUsage({
    window: 128000, reservedCompletion: 8192, effectiveThreshold: 54272, retainTarget: 19169, policySource: 'host-policy',
    events: [{ type: 'document_open', id: '1', state: 'done' }],
  })
  assert.equal(unrelated.compaction.observed, false, 'non-compaction events must not count as compaction')
  const failed = normalizeContextUsage({
    window: 128000, reservedCompletion: 8192, effectiveThreshold: 54272, retainTarget: 19169, policySource: 'host-policy',
    eventSource: 'host-compaction',
    compactionEvents: [{ eventSource: 'host-compaction', eventId: 'f', requestId: 'r', outcome: 'failed' }],
  })
  assert.equal(failed.compaction.count, 0)
  assert.match(clientHelpers.contextUsageView(failed).eventLabel, /失败|未成功/)
  const many = normalizeContextUsage({
    window: 128000, reservedCompletion: 8192, effectiveThreshold: 54272, retainTarget: 19169, policySource: 'host-policy',
    eventSource: 'host-compaction',
    compactionEvents: Array.from({ length: 51 }, (_, index) => ({
      eventSource: 'host-compaction', eventId: String(index), requestId: 'r', outcome: 'completed',
    })),
  })
  assert.equal(many.compaction.count, 51, 'summary counts must be aggregated before detail truncation')
  assert.equal(many.compaction.events.length, 50)
  assert.equal(many.compaction.truncated, true)
  const unbound = clientHelpers.contextUsageView({ ...unknown, binding: { selected: false, bound: false } })
  assert.equal(unbound.capacityText, '未选择具体会话')
  assert.match(unbound.detail, /宿主未提供数据/)
  const hostMissing = clientHelpers.contextUsageView({ status: 'unknown',
    binding: { selected: true, bound: false, reason: '宿主未提供数据' } })
  assert.equal(hostMissing.capacityText, '宿主未提供数据')
  assert.match(hostMissing.detail, /宿主未提供数据/)
  const bound = clientHelpers.contextUsageView({ ...observed, binding: { selected: true, bound: true,
    sessionId: 'session-a', requestId: 'request-a', reportedAt: '2026-12-16T00:00:00Z', source: 'host-metric' } })
  assert.match(bound.detail, /会话 session-a/)
  assert.match(bound.detail, /请求 request-a/)
  assert.match(bound.detail, /计量时间 2026-12-16T00:00:00Z/)
  assert.match(bound.detail, /计量来源 host-metric/)
  assert.ok(source.includes('var contextView = contextUsageView(summary.contextUsage)'))
  assert.ok(source.includes('h("span", null, "单次上下文"), h("strong", null, contextView.capacityText)'))
  assert.ok(source.includes('"data-context-state": contextView.status'))
  assert.ok(!source.includes('h("strong", null, "当前请求未提供容量信息"),'))
  assert.ok(source.includes('dashboardContext.sessionId = selectedRef.rootId'),
    'the global dashboard only binds context usage when a concrete session detail is open')
})

await test('compaction summary orders the complete set before folding details and never trusts array position', () => {
  const base = {
    window: 128000, reservedCompletion: 8192, effectiveThreshold: 54272, retainTarget: 19169,
    policySource: 'host-policy', modelVersion: 'fixture-model', eventSource: 'host-compaction',
  }
  const makeEvent = (index, outcome = 'completed', extra = {}) => ({
    eventSource: 'host-compaction', eventId: 'event-' + index, requestId: 'request-' + index,
    outcome, eventSeq: index, occurredAt: '2026-12-15T12:00:00.000Z', ...extra,
  })
  const summarize = (events, extra = {}) => normalizeContextUsage({
    ...base, compactionEvents: events, ...extra,
  })

  const none = summarize([])
  assert.deepEqual([none.compaction.total, none.compaction.latestKnown, none.compaction.latestReason],
    [0, false, 'none'])
  assert.equal(clientHelpers.contextUsageView(none).eventLabel, '未观测到压缩事件')

  const single = summarize([makeEvent(0, 'completed', { eventSeq: null, occurredAt: null })])
  assert.deepEqual([single.compaction.total, single.compaction.latestKnown, single.compaction.latestStatus],
    [1, true, 'completed'], 'one complete-source event can be the latest without a timestamp')

  const fifty = summarize(Array.from({ length: 50 }, (_, index) => makeEvent(index)))
  assert.deepEqual([fifty.compaction.total, fifty.compaction.events.length, fifty.compaction.displayTruncated],
    [50, 50, false])
  const fiftyOne = summarize(Array.from({ length: 51 }, (_, index) => makeEvent(index,
    index === 50 ? 'failed' : 'completed')))
  assert.equal(fiftyOne.compaction.count, 50)
  assert.equal(fiftyOne.compaction.failed, 1)
  assert.equal(fiftyOne.compaction.latest.eventId, 'event-50')
  assert.equal(fiftyOne.compaction.latestStatus, 'failed')
  assert.equal(fiftyOne.compaction.events.length, 50)
  assert.equal(fiftyOne.compaction.events[0].eventId, 'event-1', 'folded details keep the newest 50')
  assert.equal(fiftyOne.compaction.events[49].eventId, 'event-50')
  assert.equal(fiftyOne.compaction.displayTruncated, true)
  assert.equal(fiftyOne.compaction.sourceTruncated, false)
  assert.equal(clientHelpers.contextUsageView(fiftyOne).eventLabel,
    '最近状态：失败 · 失败或取消 1 次')

  const reverse = summarize([
    makeEvent(1, 'completed', { eventSeq: null, occurredAt: '2026-12-15T12:10:00+08:00' }),
    makeEvent(0, 'failed', { eventSeq: null, occurredAt: '2026-12-15T12:00:00+08:00' }),
  ])
  assert.equal(reverse.compaction.orderBasis, 'time')
  assert.equal(reverse.compaction.latest.outcome, 'completed')
  assert.deepEqual(reverse.compaction.events.map(event => event.outcome), ['failed', 'completed'])
  assert.equal(clientHelpers.contextUsageView(reverse).eventLabel, '最近状态：完成 · 失败或取消 1 次')

  const duplicate = summarize([
    makeEvent(0, 'pending', { occurredAt: '2026-12-15T12:00:00Z' }),
    makeEvent(0, 'completed', { occurredAt: '2026-12-15T12:01:00Z' }),
  ])
  assert.deepEqual([duplicate.compaction.total, duplicate.compaction.count, duplicate.compaction.latestStatus],
    [1, 1, 'completed'], 'repeated notifications for one event count once and keep its terminal state')

  const sameTime = summarize([
    makeEvent(1, 'completed', { eventSeq: null, occurredAt: '2026-12-15T12:00:00Z' }),
    makeEvent(2, 'failed', { eventSeq: null, occurredAt: '2026-12-15T12:00:00Z' }),
  ])
  assert.equal(sameTime.compaction.latestKnown, false)
  assert.equal(sameTime.compaction.latestReason, 'same_time')
  const sameTimeView = clientHelpers.contextUsageView(sameTime)
  assert.match(sameTimeView.eventLabel, /最近状态无法确认/)
  assert.match(sameTimeView.detail, /相同发生时间/)

  const missingZone = summarize([
    makeEvent(1, 'completed', { eventSeq: null, occurredAt: '2026-12-15T12:00:00' }),
    makeEvent(2, 'failed', { eventSeq: null, occurredAt: '2026-12-15T12:01:00' }),
  ])
  assert.equal(missingZone.compaction.latestKnown, false)
  assert.equal(missingZone.compaction.latestReason, 'missing_or_invalid_time')
  assert.match(clientHelpers.contextUsageView(missingZone).detail, /带时区的有效发生时间/)
  const invalidOffset = summarize([
    makeEvent(1, 'completed', { eventSeq: null, occurredAt: '2026-12-15T12:00:00+25:00' }),
  ])
  assert.equal(invalidOffset.compaction.events[0].occurredAt, null)

  const contradictory = summarize([
    makeEvent(0, 'completed', { occurredAt: '2026-12-15T12:01:00Z' }),
    makeEvent(0, 'failed', { occurredAt: '2026-12-15T12:02:00Z' }),
  ])
  assert.deepEqual([contradictory.compaction.total, contradictory.compaction.count,
    contradictory.compaction.failed, contradictory.compaction.uncertain,
    contradictory.compaction.latestStatus], [1, 0, 0, 1, 'uncertain'])

  const lateCompletion = summarize([
    makeEvent(0, 'cancelled', { occurredAt: '2026-12-15T12:01:00Z' }),
    makeEvent(0, 'completed', { occurredAt: '2026-12-15T12:02:00Z' }),
  ])
  assert.deepEqual([lateCompletion.compaction.count, lateCompletion.compaction.cancelled,
    lateCompletion.compaction.uncertain], [0, 0, 1])

  const crossSession = summarize([
    makeEvent(0, 'completed', { sessionId: 'session-a' }),
    makeEvent(1, 'failed', { sessionId: 'session-b' }),
  ], { sessionId: 'session-a' })
  assert.equal(crossSession.compaction.total, 1)
  assert.equal(crossSession.compaction.count, 1)
  assert.equal(crossSession.compaction.ignoredForeignCount, 1)
  assert.deepEqual(crossSession.compaction.events.map(event => event.eventId), ['event-0'])
  const scopeConflict = summarize([
    makeEvent(0, 'completed', { sessionId: 'session-a' }),
    makeEvent(1, 'failed', { sessionId: 'session-b' }),
  ])
  assert.equal(scopeConflict.compaction.scopeConflict, true)
  assert.equal(scopeConflict.compaction.total, 0)
  assert.equal(scopeConflict.compaction.ignoredForeignCount, 2)
  const conflictView = clientHelpers.contextUsageView(scopeConflict)
  assert.match(conflictView.eventLabel, /最近状态无法确认/)
  assert.match(conflictView.detail, /归属范围不一致/)

  const partial = summarize(Array.from({ length: 50 }, (_, index) => makeEvent(index)), { truncated: true })
  assert.equal(partial.compaction.sourceTruncated, true)
  assert.equal(partial.compaction.displayTruncated, false, 'source truncation must be separate from 50-row UI folding')
  assert.equal(partial.compaction.latestKnown, false)
  const partialView = clientHelpers.contextUsageView(partial)
  assert.match(partialView.eventLabel, /最近状态无法确认/)
  assert.match(partialView.detail, /源明细不完整/)
  assert.doesNotMatch(partialView.detail, /界面明细已截断/)
  const partialFolded = summarize(Array.from({ length: 51 }, (_, index) => makeEvent(index)), { truncated: true })
  const partialFoldedView = clientHelpers.contextUsageView(partialFolded)
  assert.match(partialFoldedView.detail, /源明细不完整/)
  assert.match(partialFoldedView.detail, /界面明细已截断/)
  assert.equal(partialFolded.compaction.events.length, 50)

  const zeroCompletion = summarize([
    makeEvent(0, 'failed', { occurredAt: '2026-12-15T12:01:00Z' }),
    makeEvent(1, 'pending', { occurredAt: '2026-12-15T12:02:00Z' }),
    { eventSource: 'host-compaction', outcome: 'mystery', occurredAt: '2026-12-15T12:03:00Z' },
  ])
  assert.deepEqual([zeroCompletion.compaction.count, zeroCompletion.compaction.failed,
    zeroCompletion.compaction.pending, zeroCompletion.compaction.uncertain, zeroCompletion.compaction.total],
  [0, 1, 1, 1, 3])
  const zeroView = clientHelpers.contextUsageView(zeroCompletion)
  assert.match(zeroView.eventLabel, /失败或取消 1 次/)
  assert.match(zeroView.eventLabel, /进行中 1 次/)
  assert.match(zeroView.eventLabel, /结果未确认 1 次/)
  assert.match(zeroView.detail, /计数：完成 0 · 失败 1 · 取消 0 · 进行中 1 · 未确认 1/)
  assert.doesNotMatch(zeroView.eventLabel + zeroView.detail, /completed|failed|pending|uncertain/)

  const sameSequence = summarize([
    makeEvent(7, 'completed', { occurredAt: '2026-12-15T12:01:00Z' }),
    makeEvent(7, 'failed', { eventId: 'other-event', requestId: 'other-request',
      occurredAt: '2026-12-15T12:02:00Z' }),
  ])
  assert.equal(sameSequence.compaction.latestKnown, false)
  assert.equal(sameSequence.compaction.latestReason, 'same_sequence')
})

await test('local Saker API aborts stalled requests instead of spinning forever', async () => {
  const start = source.indexOf('var dshCsrf = {};')
  const end = source.indexOf('\nvar MODES =')
  assert.ok(start >= 0 && end > start, 'API helper slice must exist')
  const slice = source.slice(start, end)
    .replace('var SAKER_API_PROBE_TIMEOUT_MS = 8000;', 'var SAKER_API_PROBE_TIMEOUT_MS = 30;')
    .replace('var SAKER_API_TIMEOUT_MS = 300000;', 'var SAKER_API_TIMEOUT_MS = 30;')
  const sandbox = {
    setTimeout, clearTimeout, Promise, Error, JSON, Object, Number, String, AbortController,
    fetch: (url, options = {}) => {
      if (String(url).endsWith('/csrf')) {
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' },
          text: () => Promise.resolve('{"token":"test-token"}') })
      }
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => {
          const error = new Error('aborted')
          error.name = 'AbortError'
          reject(error)
        })
      })
    },
  }
  runInNewContext(slice + ';this.api = api;this.fetchSaker = fetchSaker', sandbox)
  assert.equal(typeof sandbox.fetchSaker, 'function')
  await assert.rejects(() => sandbox.api('test.slow', {}), /Saker 本机接口响应超时/)
  assert.ok(source.includes('return fetchSaker("/dsh-hunter/verify.live"'),
    'the hunter live check must use the same bounded local request path')
})

await test('prompt drawer changes to list/detail below 760px content width', () => {
  assert.ok(source.includes('container-type:inline-size!important;container-name:dsh-prompt!important'))
  assert.ok(source.includes('@container dsh-prompt (max-width:759px)'))
  assert.ok(source.includes('.dsh-prompt-body:not(.is-editing) .dsh-prompt-main'))
  assert.ok(source.includes('.dsh-prompt-body.is-editing .dsh-prompt-list'))
  assert.ok(source.includes('.dsh-prompt-titlebar .dsh-prompt-back{display:inline-flex}'))
  const narrowListFill = source.indexOf('@container dsh-prompt (max-width:759px){.dsh-prompt-list{width:100%!important}}')
  const narrowWidthOverride = source.indexOf('@media(max-width:560px){.dsh-prompt-list{width:168px}}')
  assert.ok(narrowListFill > narrowWidthOverride && narrowWidthOverride >= 0,
    'the container query must restore full-width list after the compact viewport width overrides')
  assert.match(source, /\.dsh-prompt-overlay \.dsh-prompt-drawer[^{}]*\{position:absolute!important;/,
    'the drawer must be styled by its modal overlay, not by a chat-setup ancestor')
  assert.ok(!source.includes('@media(max-width:600px){.dsh-prompt-overlay{padding:8px}.dsh-prompt-list{width:100%;border:0}'),
    'the old 600px viewport rule must not remain')
  function drawerLayout(contentWidth) {
    return contentWidth < 760 ? 'list-detail' : 'split'
  }
  assert.equal(drawerLayout(759), 'list-detail')
  assert.equal(drawerLayout(760), 'split')
  assert.equal(drawerLayout(799), 'split')
})

await test('任务页只显示五个固定页签并保留记录/资产子视图', () => {
  assert.match(source, /var SAKER_TASK_TABS_V2 = \[[\s\S]*?id: "overview"[\s\S]*?id: "execution"[\s\S]*?id: "exploration"[\s\S]*?id: "findings"[\s\S]*?id: "assets"[\s\S]*?\];/)
  assert.ok(source.includes('label: "测试资产"'))
  assert.ok(source.includes('"aria-label": "测试资产视图"'))
  assert.ok(source.includes('"执行记录"'))
  assert.ok(source.includes('"模型用量"'))
  assert.ok(source.includes('"data-saker-round-switch": "1"'))
  assert.ok(source.includes('taskSectionState = useState("rounds")'))
  assert.ok(source.includes('"aria-selected": taskSection === item[0] ? "true" : "false"'))
  assert.ok(!source.includes('setHomeTab(item[0]);\n\t\t\t\t\t\tsetPage("dashboard");'),
    'task subpages must stay under the task navigation')
  assert.ok(source.includes('setPage("tasks");\n\t\t\tsetTaskSection("projects");'),
    'returning from a target opened in tasks must restore the projects subpage')
})

await test('顶栏和详情栈使用来源快照，不继承任务子页', () => {
  assert.ok(source.includes('if (["dashboard", "tasks", "evidence", "attention"].includes(id))'))
  assert.ok(source.includes('if (page !== "task") setRootId("")'))
  assert.ok(source.includes('detailTab: detailTab, materialOffset: materialOffset'))
  assert.ok(source.includes('function changeDetailTab(value)'))
  assert.ok(source.includes('function changeMaterialOffset(value)'))
  assert.ok(source.includes('setDetailTab(remainingRef ? (remainingRef.detailTab || "summary") : "summary")'))
  assert.ok(source.includes('page === "target" ? (targetOriginRef.current && targetOriginRef.current.page === "tasks" ? "tasks" : "dashboard")'))
  assert.ok(source.includes('assetMapOriginRef.current = null;\n\t\t\topenAssetMap("", "", null);\n\t\t\tassetMapOriginRef.current = null;'),
    'direct top-level asset navigation must not inherit a return source')
})

await test('发现页只保留发现，全局 HTTP 只在更多记录中', () => {
  assert.match(source, /var SAKER_EVIDENCE_TABS_V2 = \[\s*\{ id: "findings", label: "发现" \},?\s*\];/)
  assert.ok(!source.includes('var SAKER_EVIDENCE_TABS_V2 = [\n\t{ id: "findings", label: "发现" },\n\t{ id: "traffic"'),
    'evidence must not expose a second global HTTP tab')
})

await test('比赛面板只显示资料状态，不提供第二套知识库', () => {
  const start = source.indexOf("} else if(view[0]==='knowledge'){")
  const end = source.indexOf("} else if(view[0]==='detail'", start)
  assert.ok(start >= 0 && end > start, 'competition knowledge status block must exist')
  const block = source.slice(start, end)
  assert.ok(block.includes('dsh 设置 → Saker 知识库'))
  assert.ok(!/knowledge\.(toggle|import|delete)|type:'file'|搜索本地资料|移除索引/.test(block),
    'competition status must not keep its own import/search/delete/toggle UI')
})

await test('首页、顶栏和资产清单共用资产图入口', () => {
  assert.match(source, /var SAKER_WB_NAV_V2 = \[[\s\S]*id: "assetmap", label: "资产"/)
  assert.ok(source.includes('openAssetMap("", "", null)'))
  assert.ok(source.includes('openAssetMap(owner, round, findRoundRow(owner, round), "assetmap:evidence")'))
  assert.ok(!source.includes('"assetmap.rounds"'))
})

await test('资产图默认读资产索引，嵌套详情保持同一画布', () => {
  assert.match(source, /useWorkbenchQuery\("assets\.map"[\s\S]{0,180}page === "assetmap"/)
  assert.ok(source.includes('key: mapSelected?.id || "asset-graph", graph: mapGraph'))
  assert.ok(source.includes('kind: "project"') && source.includes('kind: "service"'))
  assert.ok(source.includes('graphScreen ? (selectedStack.length > 1 ? "返回节点" : page === "assetmap" ? "返回资产图" : "返回图")'))
  assert.ok(source.includes('onClick: props.onClose }, props.returnLabel || "关闭"'))
  assert.ok(source.includes('(graphScreen ? "" : ":" + detailTab + ":" + selectedStack.length)'))
  assert.ok(source.includes('rootId: receipt.rootId || selectedRef.rootId || rootId'))
})

await test('未返回且无错误时显示加载，不把首帧渲染成零或空列表', () => {
  assert.ok(source.includes('if (!dashboard.data && !dashboard.error)'))
  assert.ok(source.includes('!attentionQuery.data && !attentionQuery.error'))
  assert.ok(source.includes('!taskQuery.data && !taskQuery.error'))
  assert.ok(source.includes('var assetBody = !mapSelected'))
  assert.ok(source.includes('assetMapQuery.error ? null'))
  assert.ok(source.includes('!assetMapQuery.data'))
  assert.ok(source.includes('h(SakerInspectorLoading'))
})

await test('轮次表不把资源释放挤进主列，完整内容留给详情', () => {
  assert.ok(source.includes('label: "任务", className: "saker-col-task"'))
  assert.ok(source.includes('label: "视图", className: "saker-col-view"'))
  assert.ok(source.includes('saker-wb-mobile-context'), '窄表把项目、环境和更新时间移到任务次行')
  assert.ok(source.includes('saker-wb-mobile-result'), '最窄的任务表把结果移入任务次行')
  assert.ok(css.includes('.saker-wb-task-table .saker-col-result'), '最窄的任务表隐藏单独结果列')
  assert.ok(!source.includes('"资源释放"'))
})

await test('任务子查询在首开当前轮时也带显式 roundId', () => {
  assert.ok(source.includes('var taskRoundId = selectedRoundId'))
  assert.match(source, /execution\.records", \{ rootId: rootId, roundId: taskRoundId \}/)
  assert.match(source, /exploration\.graph", \{ rootId: rootId, roundId: taskRoundId \}/)
  assert.match(source, /assets\.coverage", \{ rootId: rootId, roundId: taskRoundId \}/)
  assert.match(source, /usage\.round", \{ rootId: rootId, roundId: taskRoundId \}/)
})

await test('短视口模块分类换行显示，不截掉右侧分类', () => {
  assert.match(css, /@media \(max-height:700px\)[\s\S]*?\.saker-module-cats\{[\s\S]*?flex-wrap:wrap[\s\S]*?overflow:visible/)
  assert.ok(!/\.saker-module-cats\{[\s\S]{0,120}flex-wrap:nowrap/.test(css))
})

await test('更多直接提供 HTTP 与文件入口并共用轮次选择', () => {
  assert.match(source, /\{ id: "http", label: "HTTP 记录" \}/)
  assert.match(source, /\{ id: "files", label: "文件" \}/)
  assert.match(source, /resourceHttpQuery = useWorkbenchQuery\("traffic\.list",[\s\S]{0,120}scope: rootId \? "all" : roundScope/)
  assert.match(source, /resourceFilesQuery = useWorkbenchQuery\("assets\.list",[\s\S]{0,120}scope: rootId \? "all" : roundScope/)
  assert.ok(source.includes('aria-label": "选择资源页轮次"'))
  assert.ok(source.includes('"data-saker-http-scope": resourceTab === "http" ? roundScope : undefined'))
  assert.ok(source.includes('"data-saker-file-scope": resourceTab === "files" ? roundScope : undefined'))
  assert.match(source, /onOpenHttp: function \(\) \{[\s\S]{0,240}setRootId\(""\);[\s\S]{0,120}onNavigate\("resources"\);/)
  assert.equal((source.match(/renderPager\("resources\.http"/g) || []).length, 1,
    'HTTP 列表只保留一组分页控件')
  assert.equal((source.match(/renderPager\("resources\.files"/g) || []).length, 1,
    '文件列表只保留一组分页控件')
})

await test('报告预览绑定轮次并在过期后就地刷新', () => {
  assert.match(source, /delivery\.bundle", \{ sessionId: owner, roundId: ownerRound, preview: true \}/)
  assert.match(source, /delivery\.bundle", \{ sessionId: owner, roundId: ownerRound, expectedSnapshot: handoff\.data\.snapshot \}/)
  assert.ok(source.includes('state.stale ? h("div"'))
  assert.ok(source.includes('"刷新预览"'))
  assert.ok(source.includes('if (handoff) openHandoff();'))
})

await test('回原会话前保存任务路由，重新进入时恢复原位置', () => {
  assert.ok(source.includes('const routeKey = "saker.wb.route.v1"') || source.includes('var routeKey = "saker.wb.route.v1"'))
  assert.ok(source.includes('已恢复上次打开的任务位置'))
  assert.match(source, /function openConversationFor\(id\)[\s\S]{0,220}saveRoute\(\)/)
})

await test('图节点优先按 sourceRefs 打开原件，只有摘要的来源禁用打开', () => {
  assert.match(source, /function openGraphSourceRef\(ref, node, ownerOverride, roundOverride\)[\s\S]*\["receipt", "execution", "http"\]/)
  assert.match(source, /function openExplorationNode\(node\)[\s\S]*var sourceRefs = Array\.isArray\(node\.sourceRefs\)/)
  assert.ok(source.includes('openable ? "打开" : "仅摘要"'))
  assert.ok(source.includes('该来源只有摘要，没有可打开的原件'))
  assert.ok(source.includes('selectedRef.kind === "graph"'))
  assert.ok(source.includes('focusGraphNode(selectedRef.node && selectedRef.node.id || selectedRef.id)'))
})

await test('待办返回保留原卡片焦点', () => {
  assert.ok(source.includes('openRoot(row.rootId, "overview", null, "", "attention:" + row.id)'))
  assert.ok(source.includes('function openRoot(id, tab, row, roundId, focusKey)'))
  assert.ok(source.includes('"data-saker-row": "attention:" + row.id'))
  assert.ok(source.includes('function focusRow(key, attempt)'))
  assert.ok(source.includes('focusRow(key, (attempt || 0) + 1)'))
  assert.ok(source.includes('(attempt || 0) < 30'))
})

await test('共用正文内距和长值折行规则实际存在', () => {
  assert.ok(css.includes('--saker-card-pad:18px'))
  assert.ok(css.includes('--saker-card-pad:14px'))
  assert.ok(css.includes('.saker-wb-cardbody{padding:var(--saker-card-pad);min-width:0}'))
  assert.ok(css.includes('.saker-wb-longvalue{min-width:0;white-space:normal;overflow-wrap:anywhere'))
  assert.ok(css.includes('.saker-wb-v2 .saker-wb-linkrow .saker-wb-cell-main'))
  assert.ok(css.includes('overflow-wrap:anywhere;word-break:break-word;user-select:text'))
  assert.ok(css.includes('.saker-wb-detailback{display:none}'))
  assert.ok(css.includes('@container (max-width:860px){.saker-wb-detailback{display:inline-flex}}'))
  assert.ok(source.includes('className: "saker-wb-cardbody"'))
})

await test('数据管理预览首屏给出处理数、跳过数和取消动作', () => {
  assert.ok(source.includes('预览永久清理'))
  assert.ok(source.includes('已选 " + selectedCount + " 轮'))
  assert.ok(source.includes('实际处理 " + preview.impact.rounds + " 轮'))
  assert.ok(source.includes('跳过 " + (preview.impact.skipped || 0) + " 轮'))
  assert.ok(source.includes('onClick: closePreview'))
  assert.ok(source.includes('previewFocus.current = document.activeElement'))
  assert.ok(source.includes('查看需跳过 " + preview.skipped.length + " 项'))
  assert.match(css, /\.saker-wb-management-preview\{[\s\S]{0,160}position:sticky/)
})

await test('页名和任务标题按文档保持在 22–24px 字阶', () => {
  assert.match(css, /\.saker-wb-v2 \.saker-wb-intro h1,\.saker-wb-v2 \.saker-wb-page-title\{\s*font-size:calc\(var\(--dsh-content-font-size,14px\) \* 1\.714\)/)
  assert.match(css, /\.saker-wb-v2 \.saker-wb-task-title\{[\s\S]{0,260}?font-size:calc\(var\(--dsh-content-font-size,14px\) \* 1\.571\)/)
  assert.ok(!css.includes('* 2.142857'))
  assert.ok(!css.includes('* 1.786'))
})

await test('概览最近发现和优先复核关闭后回到触发按钮', () => {
  assert.ok(source.includes('function wbFindingRowKey(row)'))
  assert.ok(source.includes('var rowKey = wbFindingRowKey(row)'))
  assert.ok(source.includes('var titleMarker = (findingView === "priority" ? "overview-priority:" : "overview-title:") + rowKey'))
  assert.ok(source.includes('"data-saker-row": "overview-original:" + rowKey'))
  assert.ok(source.includes('"data-saker-row": titleMarker'))
  assert.ok(source.includes('onOpenFinding(row, titleMarker)'))
  assert.ok(source.includes('onOpenOriginal(row, "overview-original:" + rowKey)'))
  assert.ok(source.includes('if (focusKey) returnFocusRef.current = focusKey'))
})

await test('任务发现页标出未归属当前轮的任务级发现', () => {
  assert.ok(source.includes('currentRoot.unattributedFindings > 0'))
  assert.ok(source.includes('条任务级发现未归属当前轮'))
  assert.ok(source.includes('可在全局「发现」中查看'))
  assert.ok(source.includes('"查看任务级发现"'))
  assert.ok(source.includes('setSelectedRoundId("")'))
  assert.ok(source.includes('setRootId(rootId)'))
  assert.ok(source.includes('任务级发现：包含未归属当前轮的记录。'))
  assert.ok(source.includes('"只看当前轮"'))
})

await test('任务记录关闭后回到原执行行', () => {
  assert.ok(source.includes('function executionRowKey(row)'))
  assert.ok(source.includes('returnFocusRef.current = executionRowKey(row)'))
  assert.ok(source.includes('var key = executionRowKey(row)'))
})

await test('历史轮保留五个任务标签，总览仍是只读快照', () => {
  assert.ok(source.includes('var taskTabbar = h("div", { className: "saker-wb-tabbar saker-wb-task-tabs"'))
  assert.ok(source.includes('历史轮次是只读快照；记录、发现、资产和探索链路只读取该轮已保存的数据。'))
  assert.ok(source.includes('if (taskTab === "overview")'))
  assert.ok(source.includes('body = h("div", { className: "saker-wb-taskgrid", "data-saker-historical": "1" }, historicalSnapshot)'))
  assert.ok(source.includes('historicalSnapshot'))
  assert.ok(source.includes('"data-saker-action": "export", onClick: openHandoff }, "导出报告")'))
  assert.ok(!source.includes('historical ? null : h("button", { type: "button", className: "saker-wb-btn primary", "data-saker-action": "export"'))
})

await test('资源选择显示环境和轮次时间', () => {
  assert.ok(source.includes('" · 环境未记录"'))
  assert.ok(source.includes('" · " + (round.environmentId || "环境未记录")'))
})

await test('诊断显示完整客户端 SHA 和安装包明细', () => {
  assert.ok(source.includes('if (!diagnosticsQuery.data)'),
    'diagnostics must not render unknown facts before the first successful read')
  assert.ok(source.includes('h(SakerInspectorLoading, { label: "读取诊断数据…" })'))
  assert.ok(source.includes('h("dt", null, "客户端文件 SHA256"), h("dd", { className: "saker-wb-longvalue" }, diagnostics.clientDigest || "未知")'))
  assert.ok(!source.includes('diagnostics.clientDigest || "").slice(0, 16)'))
  assert.ok(source.includes('h("summary", null, "查看安装包名称、路径与 SHA256")'))
  assert.ok(source.includes('item.artifact || "路径未记录"'))
  assert.ok(source.includes('item.sha256 || "SHA256 未记录"'))
  assert.ok(css.includes('.saker-wb-linkrow .saker-wb-cell-main{display:flex;flex-direction:column'))
  assert.ok(source.includes('rootSelected: true'))
})

await test('F01–F05 UI guards keep object versions, stale replies, evidence and per-day usage honest', () => {
  assert.ok(source.includes('var sameObject=!!(selected&&String(selected.id)===String(saved.id)'))
  assert.ok(source.includes('currentSelection[1](result.activeSelection||null)'))
  assert.ok(source.includes('activeSelection?h("small",null,"下一条："'))
  assert.ok(source.includes('function analysisMethodApplicability(method)'))
  assert.ok(source.includes('在会话输入框上方的「会话模式」里选择；这里只管理正文、适用说明和分类'))
  assert.ok(source.includes('openable ? "查看依据" : "依据" + referenceLabel'))
  assert.ok(source.includes('var tokenView = tokenUsageView(token, props.tokenDay, props.tokenLoading === true, props.tokenError || "")'))
  assert.ok(source.includes('var shownAvailable = tokenView.hasData'))
  assert.ok(source.includes('selectedDay && selectedDay.unknownCalls'))
  assert.ok(source.includes('selectedDay && selectedDay.unsettledCalls'))
  assert.ok(source.includes('token.scopeLabel || "当前范围"'))
  assert.ok(source.includes('token.outsideScopeCount'))
  assert.ok(source.includes('bodyMarkdown'))
  assert.ok(source.includes('saker-method-properties'))
  assert.ok(source.includes('h("label",{className:"saker-field"},h("span",null,"正文")'))
})

await test('B02 scope switch, workspace subscription and data management are wired', () => {
  assert.ok(source.includes('{ id: "data", label: "数据管理" }'))
  assert.ok(source.includes('function SakerScopeSwitch(props)'))
  assert.ok(source.includes('function SakerDataManagement(props)'))
  assert.ok(source.includes('kind: "manage.list"'))
  assert.ok(source.includes('kind: "manage.preview"'))
  assert.ok(source.includes('"round.manage"'))
  assert.ok(source.includes('var listErrorState = useState(""), listError = listErrorState[0], setListError = listErrorState[1];'))
  assert.ok(source.includes('var actionErrorState = useState(""), actionError = actionErrorState[0], setActionError = actionErrorState[1];'))
  assert.ok(source.includes('setActionError(wbErrorText(failure));'))
  assert.ok(source.includes('function wbErrorText(error)'))
  assert.ok(source.includes('actionError ? h("div", { className: "saker-wb-error", role: "alert" }, actionError) : null'))
  assert.ok(source.includes('"workspace.rebind"'))
  assert.ok(source.includes('"关联到当前工作区"'))
  assert.ok(source.includes('"重新关联工作区"'))
  assert.ok(source.includes('"管理记录"'))
  assert.ok(source.includes('kind: "manage.pending-files"'))
  assert.ok(source.includes('"文件待回收"'))
  assert.ok(source.includes('"重试回收"'))
  assert.ok(source.includes('source.subscribe(schedule)'))
  assert.ok(source.includes('snapshot.phase !== "ready" || snapshot.state !== "idle"'))
  assert.ok(source.includes('history: roundScope === "current" ? "" : "all", scope: roundScope'))
  assert.ok(source.includes('h(SakerScopeSwitch, { value: roundScope, onChange: changeRoundScope })'))
  assert.ok(css.includes('.saker-wb-scopeswitch'))
  assert.ok(css.includes('.saker-wb-management-filters'))
  assert.ok(css.includes('.saker-wb-management-pending'))
  assert.ok(source.includes('记录已变化，已重新生成预览；请再核对本轮对象和共享原件。'),
    'a stale cleanup confirm must regenerate preview in place')
})

await test('F10–F14 expose top pagination, readable skips, unassigned filtering and honest mode copy', () => {
  assert.ok(source.includes('className: "saker-wb-toolbar-pager"'))
  assert.ok(source.includes('className: "saker-wb-pager" + (inline ? " is-inline" : "")'))
  assert.ok(source.includes('pagination: renderPager("tasks", taskQuery'))
  assert.ok(source.includes('pagination: renderPager("evidence." + evidenceTab, evidenceQuery'))
  assert.ok(source.includes('pagination: renderPager("resources.files", resourceFilesQuery'))
  assert.ok(source.includes('className: "saker-wb-listnav"'))
  assert.ok(source.includes('h(SakerPager, { page: meta, loaded: rows.length, hasPrev: stack.length > 0, inline: true'))
  assert.ok(source.includes('h("strong", null, item.title || "未命名轮次")'))
  assert.ok(source.includes('h("summary", null, "查看轮次 ID")'))
  assert.ok(source.includes('item.reason,'))
  assert.ok(source.includes('h("option", { value: "unfiled" }, "未归属")'))
  assert.ok(source.includes('未归属轮次不会被隐藏，也不会被当成项目记录'))
  assert.ok(source.includes('h("button", { type: "button", className: "saker-wb-btn primary", onClick: function () {'))
  assert.ok(source.includes('setHomeTab("rounds");'))
  assert.ok(source.includes('resetList("tasks", { text: "", state: "", unfiled: true });'))
  assert.ok(source.includes('这里只限制请求方法，不保证目标没有副作用'))
  assert.ok(source.includes('需要完全离线时，请关闭上方的“允许测试访问这些地址”'))
  assert.ok(!source.includes('不会提交、修改或删除网站数据。'))
  assert.ok(source.includes('会话模式：读取中…'))
  assert.ok(source.includes('function analysisReferenceLabel'))
  assert.ok(!source.includes('本次参考'))
  assert.ok(!source.includes('dsh-chat-method-select'))
  assert.ok(modeGroupSource.includes('会话模式：'))
  assert.ok(modeGroupSource.includes('未读取 · 重试'))
  assert.ok(!modeGroupSource.includes('案例测试'))
  assert.ok(!modeGroupSource.includes('比赛模式'))
  assert.match(modeGroupSource, /id: "free", label: "Web 安全测试".*preset: "pentest"/)
  assert.ok(modeGroupSource.includes('ready: false'))
  assert.ok(modeGroupSource.includes('读取中…'))
  assert.ok(modeGroupSource.includes('aria-busy'))
})

await test('宿主工作区变化会轮询修订并自动刷新，无需手点刷新', () => {
  assert.ok(source.includes('var workspaceCandidates = [ctx, ctx && ctx.root, ctx && ctx.root && ctx.root.root]'))
  assert.ok(source.includes('api("workbench.query", { kind: "workspaces.status" })'))
  assert.ok(source.includes('setTimeout(check, 4000)'))
  assert.ok(source.includes('next !== signature'))
})

await test('会话模式统一入口并区分通用对话、智能判断、Web 安全测试和具体方法', () => {
  assert.ok(source.includes("if(value.mode==='raw'||value.mode==='chat-only')return '通用对话';"))
  assert.ok(source.includes("if(value.mode==='recommend')return '智能判断';"))
  assert.ok(modeGroupSource.includes('通用对话'))
  assert.ok(modeGroupSource.includes('智能判断'))
  assert.ok(modeGroupSource.includes('Web 安全测试'))
  assert.ok(modeGroupSource.includes('内置方法'))
  assert.ok(modeGroupSource.includes('个人方法'))
  assert.ok(modeGroupSource.includes('新会话打开'))
  assert.ok(modeGroupSource.includes('未读取 · 重试'))
  assert.ok(!/裸的|裸聊|裸模式/.test(source))
  assert.ok(!/裸的|裸聊|裸模式/.test(modeGroupSource))
  const start = source.indexOf('function restoreRouteForScope(lifecycle, scope)')
  const end = source.indexOf('\n\tuseEffect(function () {', start)
  assert.ok(start > 0 && end > start)
  const restore = source.slice(start, end)
  assert.ok(restore.includes('kind: "roots.detail"'),
    'a saved task route must be validated before it is restored')
  assert.ok(restore.indexOf('kind: "roots.detail"') < restore.indexOf('setPage("task")'),
    'roots.detail must run before entering the saved task page')
  assert.ok(restore.includes('routeRestoreCurrent(token)'),
    'stale route replies must be ignored before changing the page')
  assert.ok(restore.includes('clearRouteSnapshot(scope)'),
    'an invalid saved route must be cleared')
  assert.ok(restore.includes('已回到总览'),
    'an invalid saved route must explain the fallback in user-readable Chinese')
})

await test('长搜索占位文字和方法摘要卡保持足够内距', () => {
  assert.ok(css.includes('.saker-wb-v2 .saker-wb-toolbar .saker-wb-search{\n  height:34px;min-width:0;max-width:420px;flex:1 1 340px;'))
  assert.ok(css.includes('.saker-method-facts>div{\n  min-width:0;padding:14px 16px;'))
  assert.ok(css.includes('.saker-method-flowline li{\n  min-width:0;padding:12px 14px;'))
  assert.ok(css.includes('.saker-method-compact-head>.saker-settings-button{flex:0 0 auto;white-space:nowrap}'),
    'method action must stay on one line in narrow settings windows')
  assert.ok(modeGroupSource.includes('.dsh-mg-chip{'))
  assert.ok(modeGroupSource.includes('aria-label": "会话模式："'))
  assert.ok(!source.includes('className:\'dsh-chat-method-trigger\''))
  assert.ok(!source.includes('className:\'dsh-chat-method-option\''))
  assert.ok(source.includes(".dsh-prompt-overlay{position:fixed!important;inset:0!important"))
  assert.ok(source.includes("React.createElement('dialog'"))
  assert.ok(source.includes('node.showModal()'))
  assert.ok(source.includes('.dsh-prompt-overlay::backdrop{'))
  assert.ok(source.includes('hideTrigger:true'))
  assert.ok(!source.includes("if(compactBlocked)compactStatusText+=' · 新建测试'"))
  assert.ok(css.includes('.saker-knowledge-row{'))
  assert.ok(source.includes('新增笔记'))
  assert.ok(!source.includes('项目资料工作区'))
})

await test('知识库按四类来源分别计数，空目录不继承本机旧索引', () => {
  assert.ok(source.includes('var matchedCountState = useState(null)'))
  assert.ok(source.includes('setMatchedCount(debounced ? Number(value.total || 0) : null)'))
  assert.ok(source.includes('var countsState = useState({ pack: 0, public: 0, project: 0, history: 0'))
  assert.ok(source.includes('[["pack", "随包资料"], ["history", "本机历史资料"], ["public", "公共导入"], ["project", "当前项目"], ["handoff", "交接文档"]]'))
  assert.ok(!source.includes('builtinTotal > 0'))
  assert.ok(source.includes('bundleCount'))
  assert.ok(source.includes('" · 匹配 " + Number(matchedCount).toLocaleString() + " 篇"'))
  assert.ok(source.includes('function chooseTab(next)'))
  assert.ok(source.includes('setTab(next); setLoading(true); setOffset(0); setMatchedCount(null); setError("");'))
  assert.ok(source.includes('pageBaseOffset > 0 || nextOffset !== null'))
  assert.ok(source.includes('knowledge.package-preview'))
})

await test('模块详情按输入、前置、对照、矩阵、证据、交接和安全边界分层', () => {
  for (const text of ['输入', '前置与能力', '正常对照', '测试矩阵', '证据与完成', '误报与安全边界', '知识需求', '交接', '本地试算']) {
    assert.ok(source.includes(`"${text}"`), `module detail must expose ${text}`)
  }
  assert.ok(source.includes("catalog.evaluate"))
  assert.ok(source.includes('"模块本地试算 JSON"'))
  assert.ok(source.includes('function runTrial()'))
  assert.ok(source.includes('saker-module-trial-result'))
  assert.ok(source.includes("catalog.case-save"))
  assert.ok(source.includes("catalog.case-list"))
  assert.ok(source.includes("catalog.case-get"))
  assert.ok(source.includes("catalog.case-delete"))
  assert.ok(source.includes('"已保存样例"'))
  assert.ok(source.includes('"保存样例"'))
  assert.ok(source.includes('"个人参数 JSON'))
  assert.ok(source.includes('moduleOwnerKey'))
  assert.ok(source.includes('function canRunLocal('))
  assert.ok(source.includes('"修订参数"'))
  assert.ok(source.includes('className: "saker-module-panel"'))
  assert.ok(source.includes('className: "saker-module-hero"'))
  assert.ok(css.includes('.saker-module-panel{'))
  assert.ok(css.includes('.saker-module-matrix>div{grid-template-columns:42px repeat(3,minmax(0,1fr));'))
})

await test('方法库标题、模块空字段回退和卡片状态使用具体信息', () => {
  assert.ok(source.includes('title:"Saker 方法库"'))
  assert.ok(source.includes('function sakerModuleMinimumInput(detail, inputs)'))
  assert.ok(source.includes('function sakerModuleDeliverable(detail, evidence)'))
  assert.ok(source.includes('"完成判据"'))
  assert.ok(source.includes('detail.deliverable || detail.outputSummary'))
  const deliverableStart = source.indexOf('function sakerModuleDeliverable')
  const deliverableEnd = source.indexOf('\n}', deliverableStart)
  assert.ok(deliverableStart > 0 && deliverableEnd > deliverableStart)
  assert.ok(!source.slice(deliverableStart, deliverableEnd).includes('evidence.completion'))
  assert.ok(source.includes('当前定义未登记全部可选字段；以下只展示已记录内容，未登记项不作推断。'))
  assert.equal(source.split('当前定义未登记全部可选字段').length - 1, 1,
    'missing optional descriptions get one concise note instead of repeated filler')
  assert.ok(!source.includes('材料不足时保留 blocked'))
  assert.ok(!source.includes('当前版本未登记结构化变体。完整说明仍是原定义'))
  assert.ok(!source.includes('至少保存原始请求或命令、正常对照、对象与身份、时间和错误码'))
  assert.ok(!source.includes('未登记固定误报项。至少核对缓存、软 404'))
  assert.ok(source.includes('未登记变体'))
  assert.ok(source.includes('可按需调用'))
  assert.ok(css.includes('@container (max-width:560px){\n  .saker-settings-reading .saker-method-blueprint{grid-template-columns:minmax(0,1fr)}'))
})

await test('模块与知识搜索保护输入法组合，失败重试和返回焦点不是空动作', () => {
  assert.ok(source.includes('composing.current || (event.nativeEvent && event.nativeEvent.isComposing)'))
  assert.ok(source.includes('document.querySelector(".saker-module-search input")?.focus()'))
  assert.ok(source.includes('detailQuery.error ? h(SakerQueryError, { state: detailQuery, label: "模块详情", onRetry: function () { setRetry'))
  assert.ok(source.includes('query.error ? h(SakerQueryError, { state: query, label: "模块目录", onRetry: function () { setRetry'))
  assert.ok(source.includes('workflowQuery.loading&&!workflowRows.length'))
  assert.ok(source.includes('workflowQuery.error?h(SakerQueryError,{state:workflowQuery,label:"流程",onRetry:props.onRefresh})'))
  assert.ok(source.includes('searchComposing.current || (event.nativeEvent && event.nativeEvent.isComposing)'))
  assert.ok(source.includes('setSearchDraft(null); setDebounced("")'))
  assert.ok(source.includes('var totalModules = Number((data.facetCounts && data.facetCounts.total)'))
  assert.ok(source.includes('"匹配 " + String(matchedModules) + " / 共 " + String(totalModules) + " 个"'))
})

await test('交付面板覆盖权限清除、重复下载、写入失败、截断和任务结束状态', () => {
  assert.ok(source.includes('handoffDownloadRef'))
  assert.ok(source.includes('if (!handoff || !handoff.data || !handoff.data.snapshot || busy || handoffDownloadRef.current) return'))
  assert.ok(source.includes('if (seq !== handoffSeqRef.current) return'))
  assert.ok(source.includes('报告包未保存：'))
  assert.ok(source.includes('读取权限已变化；旧预览已清空，请重新打开报告。'))
  assert.ok(source.includes('data.previewTruncated ? h("div"'))
  assert.ok(source.includes('预览只展示前 120,000 字符'))
  assert.ok(source.includes('"data-saker-key-findings": "1"'))
  assert.ok(source.includes('"怎么发现"'))
  assert.ok(source.includes('"如何利用"'))
  assert.ok(!source.includes('"data-saker-action": "view-reviews"'))
  assert.ok(source.includes('未记录负责人'))
  assert.ok(source.includes('未记录人工依据复核'))
  assert.ok(!source.includes('workModeSeq'))
  assert.ok(modeGroupSource.includes('methodGeneration'))
  assert.ok(source.includes('读取工具') || source.includes('工具清单'))
  assert.ok(source.includes('!rootId ? h("div"'))
  assert.ok(source.includes('项目导出预览'))
  assert.ok(source.includes('确认下载'))
  assert.ok(source.includes('取消导出'))
  assert.ok(source.includes("preview: true"))
})

await test('ChatSetup only loads per session and never observes the whole body for placeholder rewrites', () => {
  assert.ok(!source.includes('[props.sessionId, props.session]'),
    'a new session object must not retrigger the load effect on every render')
  assert.ok(!source.includes('observer.observe(document.body,{subtree:true,childList:true,characterData:true})'),
    'placeholder rewriting must not observe and mutate the entire body')
  assert.ok(!source.includes('data-composer-placeholder'),
    'native composer placeholder is owned by the host and never rewritten by Saker')
  assert.ok(!source.includes('var retry=setTimeout(apply,500)'))
})

await test('delayed workbench restore never overrides a newer navigation, scope or reopen', async () => {
  class RestoreHooks {
    constructor() {
      this.cells = []
      this.cursor = 0
      this.pending = []
    }
    useState = (initial) => {
      const index = this.cursor++
      if (!(index in this.cells)) this.cells[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [this.cells[index].value, (next) => {
        this.cells[index].value = typeof next === 'function' ? next(this.cells[index].value) : next
      }]
    }
    useRef = (initial) => {
      const index = this.cursor++
      if (!(index in this.cells)) this.cells[index] = { ref: { current: initial } }
      return this.cells[index].ref
    }
    useEffect = (effect, deps) => {
      const index = this.cursor++
      const old = this.cells[index]
      if (!old || !deps || deps.length !== old.deps.length
        || deps.some((value, i) => !Object.is(value, old.deps[i]))) {
        this.cells[index] = { deps: deps ? deps.slice() : null, cleanup: old && old.cleanup }
        this.pending.push(() => {
          if (old && typeof old.cleanup === 'function') old.cleanup()
          const cleanup = effect()
          this.cells[index].cleanup = typeof cleanup === 'function' ? cleanup : null
        })
      }
    }
    useCallback = (fn) => fn
    run(render, props) {
      this.cursor = 0
      this.pending = []
      const tree = render(props)
      const effects = this.pending
      this.pending = []
      for (const effect of effects) effect()
      return tree
    }
    unmount() {
      for (const cell of this.cells) {
        if (cell && typeof cell.cleanup === 'function') cell.cleanup()
      }
    }
  }
  const storage = new Map()
  const timers = []
  const listeners = new Map()
  let activeHooks = null
  const createElement = (type, props, ...children) => ({
    type, props: props || {},
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
  })
  const React = {
    Component: class {},
    Fragment: 'fragment',
    createElement,
    useState: (...args) => activeHooks.useState(...args),
    useRef: (...args) => activeHooks.useRef(...args),
    useEffect: (...args) => activeHooks.useEffect(...args),
    useCallback: (...args) => activeHooks.useCallback(...args),
  }
  const patched = source
    .replace('__SAKER_ICONS__', 'var __TEST_ICONS__ = {};')
    .replace('var SAKER_WB_CSS = __SAKER_WB_CSS__;', 'var SAKER_WB_CSS = "";')
    .replace('var SAKER_DESIGN_CSS = __SAKER_DESIGN_CSS__;', 'var SAKER_DESIGN_CSS = "";')
    .replace('function api(endpoint, payload) {', 'function api(endpoint, payload) { return globalThis.__SakerRestoreApi(endpoint, payload);')
    .replace('module.exports = { name:', 'globalThis.__SakerRestoreExports = { SakerWorkbenchPage, SakerPageIntro, SakerTaskTableV2, SakerWorkbenchNav };\nmodule.exports = { name:')
  const localStorage = {
    getItem: (key) => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => storage.set(String(key), String(value)),
    removeItem: (key) => storage.delete(String(key)),
  }
  const sandbox = {
    console, JSON, Date, Math, Number, String, Array, Object, Set, Map, Promise, Error, RegExp, Symbol,
    setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: (fn) => { setTimeout(fn, 0); return 0 },
    cancelAnimationFrame: () => {},
    localStorage,
    window: null,
    document: {
      visibilityState: 'visible', activeElement: null,
      addEventListener: (name, fn, capture) => {
        const key = name + ':' + !!capture
        if (!listeners.has(key)) listeners.set(key, [])
        listeners.get(key).push(fn)
      },
      removeEventListener: () => {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
    },
    navigator: { clipboard: { writeText: async () => {} } },
    scopeContextFor: async () => ({}),
    __SakerRestoreApi: null,
  }
  sandbox.window = {
    localStorage,
    addEventListener: sandbox.document.addEventListener,
    removeEventListener: sandbox.document.removeEventListener,
    innerWidth: 1200, innerHeight: 900, scrollX: 0, scrollY: 0,
    __ModuleLoader__: { load() {} },
  }
  let factory = null
  sandbox.window.__ModuleLoader__.load = (spec) => { factory = spec.factory }
  vm.createContext(sandbox)
  vm.runInContext(patched, sandbox, { filename: 'workbench-route-probe.js' })
  factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected module ' + name)
  })
  const exp = sandbox.__SakerRestoreExports
  const rows = [
    { rootId: 'A', title: '任务 A', roundId: 'round-a', generation: 1, updatedAt: '2026-12-15T02:35:00.000Z' },
    { rootId: 'B', title: '任务 B', roundId: 'round-b', generation: 1, updatedAt: '2026-12-15T03:35:00.000Z' },
  ]
  const pendingRestore = []
  sandbox.__SakerRestoreApi = (endpoint, payload) => {
    assert.equal(endpoint, 'workbench.query')
    if (payload.kind === 'roots.detail' && payload.context && payload.context.detailMode === 'summary' && !('filter' in payload)) {
      return new Promise((resolve, reject) => pendingRestore.push({ payload, resolve, reject }))
    }
    if (payload.kind === 'roots.detail') {
      const target = rows.find((row) => row.rootId === payload.context.rootId) || rows[0]
      return Promise.resolve({ ok: true, data: { root: { ...target, businessState: 'ready', duration: { elapsedMs: 0 } }, overview: { counts: {} } }, page: { total: 0, nextCursor: null } })
    }
    if (payload.kind === 'roots.list') return Promise.resolve({ ok: true, data: rows, page: { total: rows.length, nextCursor: null } })
    if (payload.kind === 'dashboard.summary') {
      return Promise.resolve({ ok: true, data: { directory: { projects: [], unfiled: { rounds: 0 } }, activityCounts: {}, findingSeverities: {} }, page: { total: 0, nextCursor: null } })
    }
    if (payload.kind.endsWith('.list')) return Promise.resolve({ ok: true, data: [], page: { total: 0, nextCursor: null } })
    return Promise.resolve({ ok: true, data: {}, page: { total: 0, nextCursor: null } })
  }
  const routeKey = (workspace, session) => 'saker.wb.route.v1/' + encodeURIComponent(workspace) + '/' + encodeURIComponent(session)
  const saveSnapshot = (workspace, session, rootId, roundId) => {
    storage.set(routeKey(workspace, session), JSON.stringify({
      page: 'task', rootId, selectedRoundId: roundId, workspace, session,
      openedRoot: { rootId, roundId, title: rootId === 'A' ? '任务 A' : '任务 B' },
      savedAt: Date.now(), focusKey: 'task:' + rootId,
    }))
  }
  const stableCtx = {}
  const createInstance = () => {
    const hooks = new RestoreHooks()
    let props = {}
    const render = (nextProps) => {
      if (nextProps) props = nextProps
      activeHooks = hooks
      return hooks.run((value) => exp.SakerWorkbenchPage(value), { ctx: stableCtx, workspaceId: 'W1', sessionId: 'S1', ...props })
    }
    return { hooks, render, unmount: () => hooks.unmount() }
  }
  const walk = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (predicate(node)) out.push(node)
    for (const child of node.children || []) walk(child, predicate, out)
    return out
  }
  const text = (node) => typeof node === 'string' ? node
    : node && typeof node === 'object' ? (node.children || []).map(text).join('') : ''
  const content = (tree) => {
    const boundary = walk(tree, (node) => node.props && typeof node.props.build === 'function')[0]
    return boundary ? boundary.props.build() : tree
  }
  const introTitle = (tree) => {
    const node = walk(content(tree), (node) => node.type === exp.SakerPageIntro)[0]
    return node && node.props.title
  }
  const taskHeading = (tree) => text(walk(content(tree), (node) => node.props && node.props.className === 'saker-wb-task-title')[0])
  const nav = (tree) => walk(tree, (node) => node.type === exp.SakerWorkbenchNav)[0]
  const taskTable = (tree) => walk(content(tree), (node) => node.type === exp.SakerTaskTableV2 && node.props && typeof node.props.onOpen === 'function')[0]
  const tick = () => new Promise(setImmediate)
  async function scenario(mode, success) {
    pendingRestore.length = 0
    storage.clear()
    timers.length = 0
    saveSnapshot('W1', 'S1', 'A', 'round-a')
    const instance = createInstance()
    let tree = instance.render()
    await tick()
    instance.render()
    assert.equal(pendingRestore.length, 1, mode + ': restore request sent')
    const first = pendingRestore[0]
    if (mode === 'more') {
      nav(tree).props.onNavigate('resources')
      instance.render()
      assert.equal(introTitle(instance.render()), 'HTTP 记录')
    } else if (mode === 'chooseB' || mode === 'back') {
      nav(tree).props.onNavigate('tasks')
      tree = instance.render()
      const table = taskTable(tree)
      assert.ok(table, mode + ': task list is available')
      table.props.onOpen(rows[1])
      tree = instance.render()
      assert.equal(taskHeading(tree), '任务 B')
      if (mode === 'back') {
        const back = walk(content(tree), (node) => node.type === 'button' && text(node).includes('返回测试任务'))[0]
        assert.ok(back, 'back control exists')
        back.props.onClick()
        tree = instance.render()
      }
    } else if (mode === 'switch') {
      saveSnapshot('W2', 'S2', 'B', 'round-b')
      instance.render({ workspaceId: 'W2', sessionId: 'S2' })
      await tick()
      instance.render()
      assert.equal(pendingRestore.length, 2, 'second scope restore requested')
      instance.render({ workspaceId: 'W2', sessionId: 'S2' })
    }
    if (success) first.resolve({ ok: true, data: { root: { rootId: 'A', title: '任务 A', roundId: 'round-a' } } })
    else first.reject(Object.assign(new Error('delayed failure'), { code: 'root-not-found' }))
    await tick()
    tree = instance.render()
    await tick()
    tree = instance.render()
    if (mode === 'noop') {
      if (success) {
        assert.equal(taskHeading(tree), '任务 A')
        assert.ok(text(tree).includes('已恢复上次打开的任务位置'))
        assert.ok(timers.some((timer) => timer.ms === 1200 && !timer.cleared))
      } else {
        assert.equal(introTitle(tree), '总览')
        assert.ok(text(tree).includes('已回到总览'))
        assert.equal(storage.has(routeKey('W1', 'S1')), false)
      }
    } else if (mode === 'more') {
      assert.equal(introTitle(tree), 'HTTP 记录')
      assert.ok(!text(tree).includes('已恢复上次打开的任务位置'))
      assert.ok(!text(tree).includes('已回到总览'))
      assert.ok(!timers.some((timer) => timer.ms === 1200 && !timer.cleared))
    } else if (mode === 'chooseB') {
      assert.equal(taskHeading(tree), '任务 B')
      assert.ok(!text(tree).includes('已恢复上次打开的任务位置'))
      assert.ok(!text(tree).includes('已回到总览'))
      assert.ok(!timers.some((timer) => timer.ms === 1200 && !timer.cleared))
      assert.equal(JSON.parse(storage.get(routeKey('W1', 'S1'))).rootId, 'B')
    } else if (mode === 'back') {
      assert.ok(!taskHeading(tree))
      assert.ok(taskTable(tree))
      assert.ok(!text(tree).includes('已回到总览'))
      assert.equal(storage.has(routeKey('W1', 'S1')), false)
    } else if (mode === 'switch') {
      assert.equal(introTitle(tree), '总览')
      assert.ok(!text(tree).includes('已回到总览'))
      pendingRestore[1].resolve({ ok: true, data: { root: { rootId: 'B', title: '任务 B', roundId: 'round-b' } } })
      await tick()
      tree = instance.render()
      assert.equal(taskHeading(tree), '任务 B')
      assert.equal(JSON.parse(storage.get(routeKey('W1', 'S1'))).rootId, 'A', 'old scope route must not be overwritten')
      assert.equal(JSON.parse(storage.get(routeKey('W2', 'S2'))).rootId, 'B', 'new scope keeps its own route')
    }
    instance.unmount()
  }
  for (const mode of ['noop', 'more', 'chooseB', 'back', 'switch']) {
    for (const success of [true, false]) await scenario(mode, success)
  }
  for (const oldSuccess of [true, false]) {
    pendingRestore.length = 0
    storage.clear()
    timers.length = 0
    saveSnapshot('W1', 'S1', 'A', 'round-a')
    const first = createInstance()
    first.render()
    await tick()
    first.render()
    const oldRequest = pendingRestore[0]
    const primitiveState = first.hooks.cells.map((cell) => {
      if (!cell || !('value' in cell)) return '__ref__'
      return cell.value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof cell.value) ? cell.value : '__object__'
    })
    first.unmount()
    const second = createInstance()
    let tree = second.render()
    await tick()
    tree = second.render()
    assert.equal(pendingRestore.length, 2)
    nav(tree).props.onNavigate('resources')
    tree = second.render()
    assert.equal(introTitle(tree), 'HTTP 记录')
    if (oldSuccess) oldRequest.resolve({ ok: true, data: { root: { rootId: 'A', title: '任务 A', roundId: 'round-a' } } })
    else oldRequest.reject(Object.assign(new Error('old failure'), { code: 'root-not-found' }))
    await tick()
    tree = second.render()
    const after = first.hooks.cells.map((cell) => {
      if (!cell || !('value' in cell)) return '__ref__'
      return cell.value === null || ['string', 'number', 'boolean', 'undefined'].includes(typeof cell.value) ? cell.value : '__object__'
    })
    assert.deepEqual(after, primitiveState, 'an unmounted instance cannot accept later state updates')
    assert.equal(introTitle(tree), 'HTTP 记录')
    assert.ok(!text(tree).includes('已恢复上次打开的任务位置'))
    pendingRestore[1].resolve({ ok: true, data: { root: { rootId: 'A', title: '任务 A', roundId: 'round-a' } } })
    await tick()
    tree = second.render()
    assert.equal(introTitle(tree), 'HTTP 记录', 'the reopened instance also ignores a reply after user navigation')
    second.unmount()
  }
  pendingRestore.length = 0
  storage.clear()
  saveSnapshot('W1', 'S1', 'A', 'round-a')
  const first = createInstance()
  first.render()
  await tick()
  first.render()
  pendingRestore[0].resolve({ ok: true, data: { root: { rootId: 'A', title: '任务 A', roundId: 'round-a' } } })
  await tick()
  let tree = first.render()
  assert.equal(taskHeading(tree), '任务 A')
  first.unmount()
  assert.equal(JSON.parse(storage.get(routeKey('W1', 'S1'))).rootId, 'A')
  const second = createInstance()
  second.render()
  await tick()
  second.render()
  assert.equal(pendingRestore.length, 2)
  pendingRestore[1].resolve({ ok: true, data: { root: { rootId: 'A', title: '任务 A', roundId: 'round-a' } } })
  await tick()
  tree = second.render()
  assert.equal(taskHeading(tree), '任务 A')
  second.unmount()
})

await test('workbench time labels use the local timezone and invalid values are explicit', () => {
  const oldTz = process.env.TZ
  process.env.TZ = 'Asia/Hong_Kong'
  try {
    const start = source.indexOf('function wbTime(value)')
    const end = source.indexOf('function wbByteSize(', start)
    assert.ok(start > 0 && end > start)
    const helpers = runInNewContext(source.slice(start, end) + ';({wbTime})')
    assert.equal(helpers.wbTime('2026-12-15T02:35:00.000Z'), '2026-12-15 10:35')
    assert.equal(helpers.wbTime('2026-12-15T18:30:00.000Z'), '2026-12-16 02:30')
    assert.equal(helpers.wbTime('not-a-timestamp'), '时间未知')
    assert.equal(helpers.wbTime(''), '—')
  } finally {
    if (oldTz === undefined) delete process.env.TZ
    else process.env.TZ = oldTz
  }
})

console.log(failed ? '\n' + failed + ' workbench home UI checks failed' : '\nworkbench home UI wiring passed')
process.exitCode = failed ? 1 : 0
