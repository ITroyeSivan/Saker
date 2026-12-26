import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const BUCKET_HOURS = [1, 3, 6]
const FIXED_TIME_ZONE = 'Asia/Shanghai'
const PLUGIN_MESSAGE_PREFIXES = [
  'saker', 'auto-kickoff-', 'auto-advance-', 'atlas-nudge-', 'hunter-',
  'rtr-', 'refusal-guard-', 't2-task-',
]
const CONTEXT_SOURCE_KINDS = new Set([
  'runtime-context', 'skill-catalog', 'time-context', 'tool-jobs', 'ptc-mode',
  'compact-checkpoint', 'goal', 'tool-goal', 'subagent-catalog', 'context-recall',
  'session-reference', 'checkpoint', 'tool-addition',
])
const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
const CATEGORY_LABELS = {
  call: '工具调用',
  auto: '自动消息',
  client: '客户端标记',
  'confirmed-human': '已确认人工',
  unknown: '来源未知',
}

const sha = value => createHash('sha256').update(String(value)).digest('hex')
const iso = value => {
  if (value === null || value === undefined || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function localParts(ms, timeZone) {
  const date = new Date(ms)
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  })
  const parts = Object.fromEntries(formatter.formatToParts(date)
    .filter(part => part.type !== 'literal')
    .map(part => [part.type, Number(part.value)]))
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
  const offsetMinutes = Math.round((asUtc - (ms - date.getUTCMilliseconds())) / 60000)
  return {
    year: parts.year, month: parts.month, day: parts.day,
    hour: parts.hour, minute: parts.minute, second: parts.second,
    offsetMinutes,
  }
}

function pad2(value) {
  return String(value).padStart(2, '0')
}

function dateKey(parts) {
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`
}

function localLabel(parts) {
  return `${pad2(parts.month)}/${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`
}

function bucketFor(ms, hours, timeZone) {
  const parts = localParts(ms, timeZone)
  const startHour = Math.floor(parts.hour / hours) * hours
  const key = `${dateKey(parts)}T${pad2(startHour)}:00`
  const localStartAsUtc = Date.UTC(parts.year, parts.month - 1, parts.day, startHour, 0, 0)
  const startMs = localStartAsUtc - parts.offsetMinutes * 60000
  return {
    key,
    startMs,
    endMs: startMs + hours * 60 * 60 * 1000,
    label: `${pad2(parts.month)}/${pad2(parts.day)} ${pad2(startHour)}:00–${pad2(startHour + hours)}:00`,
  }
}

function minuteBucket(ms, timeZone) {
  const parts = localParts(ms, timeZone)
  const key = `${dateKey(parts)}T${pad2(parts.hour)}:${pad2(parts.minute)}`
  const startMs = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0)
    - parts.offsetMinutes * 60000
  return {
    key,
    startMs,
    endMs: startMs + 60 * 1000,
    label: `${pad2(parts.month)}/${pad2(parts.day)} ${pad2(parts.hour)}:${pad2(parts.minute)}`,
  }
}

export function findSessionTranscript(dshHome, sessionId) {
  if (!dshHome || !sessionId) return ''
  const root = path.resolve(dshHome)
  const sessionsRoot = path.join(root, 'sessions')
  if (!fs.existsSync(sessionsRoot)) return ''
  for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = path.resolve(sessionsRoot, entry.name, String(sessionId), 'session.v4.jsonl.zstd')
    if (!candidate.startsWith(sessionsRoot + path.sep)) continue
    if (fs.existsSync(candidate)) return candidate
  }
  return ''
}

export function decodeTranscriptFrames(filePath) {
  const buffer = fs.readFileSync(filePath)
  const positions = []
  let cursor = 0
  while ((cursor = buffer.indexOf(ZSTD_MAGIC, cursor)) >= 0) {
    positions.push(cursor)
    cursor += ZSTD_MAGIC.length
  }
  const events = []
  let frameErrors = 0
  let parseErrors = 0
  if (buffer.length > 0 && positions.length === 0) frameErrors += 1
  for (let index = 0; index < positions.length; index += 1) {
    const end = index + 1 < positions.length ? positions[index + 1] : buffer.length
    let text
    try {
      text = zlib.zstdDecompressSync(buffer.subarray(positions[index], end)).toString('utf8')
    } catch {
      frameErrors += 1
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try {
        events.push(JSON.parse(line))
      } catch {
        parseErrors += 1
      }
    }
  }
  return {
    events,
    bytes: buffer.length,
    sha256: sha(buffer),
    frames: positions.length,
    frameErrors,
    parseErrors,
  }
}

function resultState(event) {
  const data = event?.data || {}
  if (data.isError === true || data.error !== undefined) {
    const code = String(data.error?.code ?? data.error?.info?.code ?? data.error?.name ?? '')
    if (code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH') return 'interrupted'
    return 'error'
  }
  const content = data.message?.content
  if (Array.isArray(content) && content.some(block => block?.isError === true)) return 'error'
  return 'ok'
}

function resultCallId(event) {
  const data = event?.data || {}
  if (typeof data.subCallId === 'string') return data.subCallId
  const message = data.message || {}
  if (message.source?.kind === 'tool' && typeof message.source.callId === 'string') return message.source.callId
  if (typeof message.toolCallId === 'string') return message.toolCallId
  if (Array.isArray(message.content)) {
    return String(message.content.find(block => typeof block?.toolCallId === 'string')?.toolCallId || '')
  }
  return ''
}

function classifyLedgerMessage(message) {
  const source = message?.source && typeof message.source === 'object' ? message.source : {}
  const kind = String(source.kind || '')
  if (source.confirmedHuman === true || kind === 'confirmed-human') return 'confirmed-human'
  if (kind === 'user') {
    if (source.rpcId) return 'client'
    const id = String(message?.id || '')
    if (PLUGIN_MESSAGE_PREFIXES.some(prefix => id.startsWith(prefix))) return 'auto'
    return 'unknown'
  }
  if (!kind) return 'unknown'
  if (CONTEXT_SOURCE_KINDS.has(kind)) return 'context'
  if (source.form === 'notice' || /saker/i.test(kind)) return 'auto'
  return 'auto'
}

function streamUsage(stream) {
  if (!Array.isArray(stream)) return null
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage' && record.chunk.usage) return record.chunk.usage
  }
  return null
}

function eventUsage(event) {
  if (event?.type === 'assistant/message') return event.data?.usage || streamUsage(event.data?.stream) || null
  if (event?.type === 'assistant/attempt') return streamUsage(event.data?.stream) || null
  return null
}

function normalizeUsage(usage) {
  const numberOr = value => Number.isFinite(Number(value)) ? Number(value) : null
  const fields = {
    inputTokens: numberOr(usage?.inputTokens ?? usage?.uncachedInputTokens),
    outputTokens: numberOr(usage?.outputTokens),
    cacheReadTokens: numberOr(usage?.cacheReadTokens),
    cacheWriteTokens: numberOr(usage?.cacheWriteTokens ?? usage?.cacheCreationTokens),
  }
  const missing = USAGE_FIELDS.filter(key => fields[key] === null)
  return { fields, missing }
}

function emptyUsagePurpose() {
  return {
    calls: 0, usageRows: 0, unknownCalls: 0,
    sums: Object.fromEntries(USAGE_FIELDS.map(key => [key, 0])),
    missing: Object.fromEntries(USAGE_FIELDS.map(key => [key, 0])),
  }
}

function addUsageContribution(purpose, contribution) {
  if (!contribution) return
  for (const key of USAGE_FIELDS) {
    if (contribution.fields[key] === null) purpose.missing[key] += 1
    else purpose.sums[key] += contribution.fields[key]
  }
}

function removeUsageContribution(purpose, contribution) {
  if (!contribution) return
  for (const key of USAGE_FIELDS) {
    if (contribution.fields[key] === null) purpose.missing[key] -= 1
    else purpose.sums[key] -= contribution.fields[key]
  }
}

function finalizeUsagePurpose(purpose, { unavailableReason = '' } = {}) {
  if (unavailableReason) {
    return {
      status: 'unavailable',
      reason: unavailableReason,
      modelCalls: null,
      usageRows: null,
      unknownCalls: null,
      complete: false,
      missingFields: USAGE_FIELDS.slice(),
      fields: Object.fromEntries(USAGE_FIELDS.map(key => [key, { value: null, knownSum: null, missingCalls: null }])),
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null,
    }
  }
  const missingFields = USAGE_FIELDS.filter(key => purpose.missing[key] > 0)
  const fields = Object.fromEntries(USAGE_FIELDS.map(key => {
    const missing = purpose.missing[key]
    return [key, {
      value: missing === 0 ? purpose.sums[key] : null,
      knownSum: purpose.sums[key],
      missingCalls: missing,
    }]
  }))
  const allFieldsKnown = missingFields.length === 0 && purpose.unknownCalls === 0
  const values = Object.fromEntries(USAGE_FIELDS.map(key => [key, fields[key].value]))
  return {
    status: allFieldsKnown ? 'complete' : 'partial',
    reason: allFieldsKnown ? '' : '部分或全部调用缺少可核对的用量字段，未把缺失值当作 0。',
    modelCalls: purpose.calls,
    usageRows: purpose.usageRows,
    unknownCalls: purpose.unknownCalls,
    complete: allFieldsKnown,
    missingFields,
    fields,
    inputTokens: values.inputTokens,
    outputTokens: values.outputTokens,
    cacheReadTokens: values.cacheReadTokens,
    cacheWriteTokens: values.cacheWriteTokens,
    totalTokens: allFieldsKnown
      ? values.inputTokens + values.outputTokens + values.cacheReadTokens + values.cacheWriteTokens
      : null,
  }
}

function combineUsagePurpose(...purposes) {
  const combined = emptyUsagePurpose()
  for (const purpose of purposes) {
    combined.calls += purpose.calls
    combined.usageRows += purpose.usageRows
    combined.unknownCalls += purpose.unknownCalls
    for (const key of USAGE_FIELDS) {
      combined.sums[key] += purpose.sums[key]
      combined.missing[key] += purpose.missing[key]
    }
  }
  return combined
}

export function buildSessionLedger({
  sessionId,
  events = [],
  transcript = {},
  inheritedEventCount = 0,
  timeZone = FIXED_TIME_ZONE,
  cutoff = null,
  generatedAt = new Date().toISOString(),
}) {
  const calls = new Map()
  const messages = new Map()
  const resultStates = new Map()
  const usagePurposes = { conversation: emptyUsagePurpose(), compaction: emptyUsagePurpose() }
  let lastUsageSlot = null
  let contextEvents = 0
  let previousSeq = null
  let sequenceBreaks = 0
  let sessionCreatedAt = null
  let firstEventAt = null
  let lastEventAt = null
  let order = 0

  for (const event of events) {
    if (Number.isFinite(Number(event?.seq))) {
      const seq = Number(event.seq)
      if (previousSeq !== null && seq <= previousSeq) sequenceBreaks += 1
      previousSeq = seq
    }
    const at = Number.isFinite(Number(event?.time)) ? Number(event.time) : null
    if (event?.type === 'session' && Number.isFinite(Number(event?.createdAt))) {
      sessionCreatedAt = Number(event.createdAt)
      if (firstEventAt === null || sessionCreatedAt < firstEventAt) firstEventAt = sessionCreatedAt
    }
    if (at !== null) {
      if (firstEventAt === null || at < firstEventAt) firstEventAt = at
      if (lastEventAt === null || at > lastEventAt) lastEventAt = at
    }
    if (event?.type === 'tool/call' || event?.type === 'tool/ptc-dispatch-start') {
      const callId = String(event.data?.callId || event.data?.subCallId || '')
      if (!callId || calls.has(callId)) continue
      calls.set(callId, {
        rawId: callId,
        at,
        order: ++order,
        tool: String(event.data?.name || '').slice(0, 120),
        status: 'pending',
      })
      continue
    }
    if (event?.type === 'tool/result' || event?.type === 'tool/ptc-dispatch') {
      const callId = resultCallId(event)
      if (callId) resultStates.set(callId, resultState(event))
      continue
    }
    if (event?.type === 'llm/retry-started') {
      const turn = Number(event.data?.turn)
      const step = Number(event.data?.step)
      if (lastUsageSlot && lastUsageSlot.turn === turn && lastUsageSlot.step === step) lastUsageSlot = null
      continue
    }
    if (event?.type === 'assistant/message' || event?.type === 'assistant/attempt') {
      const purpose = usagePurposes.conversation
      const turn = Number(event.data?.turn)
      const step = Number(event.data?.step)
      const sameSlot = lastUsageSlot && lastUsageSlot.turn === turn && lastUsageSlot.step === step
      const raw = eventUsage(event)
      if (!raw) {
        if (event.type === 'assistant/message' && !sameSlot) {
          purpose.calls += 1
          purpose.unknownCalls += 1
          addUsageContribution(purpose, { fields: Object.fromEntries(USAGE_FIELDS.map(key => [key, null])), missing: USAGE_FIELDS.slice() })
          lastUsageSlot = { turn, step, unknown: true, contribution: { fields: Object.fromEntries(USAGE_FIELDS.map(key => [key, null])), missing: USAGE_FIELDS.slice() } }
        }
        continue
      }
      const normalized = normalizeUsage(raw)
      if (sameSlot) {
        removeUsageContribution(purpose, lastUsageSlot.contribution)
        if (lastUsageSlot.unknown) purpose.unknownCalls -= 1
      } else {
        purpose.calls += 1
      }
      purpose.usageRows += 1
      if (normalized.missing.length > 0) purpose.unknownCalls += 1
      addUsageContribution(purpose, normalized)
      lastUsageSlot = { turn, step, unknown: normalized.missing.length > 0, contribution: normalized }
      continue
    }
    if (event?.type === 'compaction/summary') {
      const purpose = usagePurposes.compaction
      purpose.calls += 1
      const raw = event.data?.usage
      if (!raw) {
        purpose.unknownCalls += 1
        addUsageContribution(purpose, { fields: Object.fromEntries(USAGE_FIELDS.map(key => [key, null])), missing: USAGE_FIELDS.slice() })
      } else {
        const normalized = normalizeUsage(raw)
        purpose.usageRows += 1
        if (normalized.missing.length > 0) purpose.unknownCalls += 1
        addUsageContribution(purpose, normalized)
      }
      continue
    }
    if (event?.type === 'user/message') {
      const messageId = String(event.data?.id || '')
      if (!messageId || messages.has(messageId)) continue
      const kind = classifyLedgerMessage(event.data || {})
      if (kind === 'context') {
        contextEvents += 1
        continue
      }
      messages.set(messageId, {
        rawId: messageId,
        at,
        order: ++order,
        kind,
      })
    }
  }

  const records = []
  const append = (kind, row) => {
    const at = row.at
    const ms = at === null ? null : Number(at)
    const parts = ms === null ? null : localParts(ms, timeZone)
    const minute = ms === null ? null : minuteBucket(ms, timeZone)
    const stableKey = 'r' + sha(`${sessionId}\0${kind}\0${row.rawId}`).slice(0, 16)
    records.push({
      key: stableKey,
      at: ms === null ? null : iso(ms),
      ms,
      local: parts ? localLabel(parts) : '',
      date: parts ? dateKey(parts) : '',
      minuteKey: minute ? minute.key : '',
      kind,
      categoryLabel: CATEGORY_LABELS[kind] || CATEGORY_LABELS.unknown,
      tool: kind === 'call' ? row.tool : '',
      status: kind === 'call' ? row.status : '',
      order: row.order,
    })
  }
  for (const call of calls.values()) {
    call.status = resultStates.get(call.rawId) || 'pending'
    append('call', call)
  }
  for (const message of messages.values()) {
    append(message.kind, message)
  }
  records.sort((left, right) => {
    const leftMs = left.ms === null ? Number.POSITIVE_INFINITY : left.ms
    const rightMs = right.ms === null ? Number.POSITIVE_INFINITY : right.ms
    return leftMs - rightMs || left.order - right.order
  })
  records.forEach((record, index) => {
    record.seq = index + 1
  })

  const categoryCounts = Object.fromEntries(Object.keys(CATEGORY_LABELS).map(key => [key, 0]))
  for (const record of records) categoryCounts[record.kind] = (categoryCounts[record.kind] || 0) + 1

  const dayStartMs = ms => {
    const parts = localParts(ms, timeZone)
    return Date.UTC(parts.year, parts.month - 1, parts.day) - parts.offsetMinutes * 60000
  }
  const makeBuckets = hours => {
    if (firstEventAt === null || lastEventAt === null) return []
    const start = dayStartMs(firstEventAt)
    const end = dayStartMs(lastEventAt) + 24 * 60 * 60 * 1000
    const buckets = new Map()
    for (let cursor = start; cursor < end; cursor += hours * 60 * 60 * 1000) {
      const bucket = bucketFor(cursor + 1, hours, timeZone)
      buckets.set(bucket.key, {
        key: bucket.key,
        label: bucket.label,
        startAt: iso(bucket.startMs),
        endAt: iso(bucket.endMs),
        startMs: bucket.startMs,
        count: 0,
        categories: Object.fromEntries(Object.keys(CATEGORY_LABELS).map(key => [key, 0])),
      })
    }
    for (const record of records) {
      if (record.ms === null) continue
      const bucket = bucketFor(record.ms, hours, timeZone)
      const row = buckets.get(bucket.key)
      if (!row) continue
      row.count += 1
      row.categories[record.kind] = (row.categories[record.kind] || 0) + 1
    }
    return [...buckets.values()].sort((left, right) => left.startMs - right.startMs)
      .map(({ startMs, ...row }) => row)
  }
  const buckets = Object.fromEntries(BUCKET_HOURS.map(hours => [String(hours), makeBuckets(hours)]))
  const peakBucket = buckets['1'].slice().filter(row => row.count > 0)
    .sort((left, right) => right.count - left.count)[0] || null

  const minuteMap = new Map()
  for (const record of records) {
    if (record.ms === null) continue
    const minute = minuteBucket(record.ms, timeZone)
    if (!minuteMap.has(minute.key)) {
      minuteMap.set(minute.key, {
        key: minute.key,
        label: minute.label,
        startAt: iso(minute.startMs),
        endAt: iso(minute.endMs),
        startMs: minute.startMs,
        count: 0,
        categories: Object.fromEntries(Object.keys(CATEGORY_LABELS).map(key => [key, 0])),
        recordKeys: [],
      })
    }
    const row = minuteMap.get(minute.key)
    row.count += 1
    row.categories[record.kind] = (row.categories[record.kind] || 0) + 1
    row.recordKeys.push(record.key)
  }
  const minutes = [...minuteMap.values()].sort((left, right) => left.startMs - right.startMs)

  const dateCounts = new Map()
  for (const record of records) {
    if (!record.date) continue
    if (!dateCounts.has(record.date)) {
      dateCounts.set(record.date, {
        key: record.date,
        label: record.date.replace(/^(\d{4})-/, ''),
        count: 0,
      })
    }
    dateCounts.get(record.date).count += 1
  }
  const dates = [...dateCounts.values()]

  const calculationErrors = []
  for (const hours of BUCKET_HOURS) {
    const total = (buckets[String(hours)] || []).reduce((sum, row) => sum + row.count, 0)
    if (total !== records.filter(record => record.ms !== null).length) {
      calculationErrors.push(`${hours}h bucket sum ${total} does not match records`)
    }
  }
  const minuteTotal = minutes.reduce((sum, row) => sum + row.count, 0)
  if (minuteTotal !== records.filter(record => record.ms !== null).length) {
    calculationErrors.push(`minute sum ${minuteTotal} does not match records`)
  }
  const fragmentErrors = (transcript.frameErrors || 0) + (transcript.parseErrors || 0) + sequenceBreaks
  const completeness = fragmentErrors > 0 || calculationErrors.length > 0 ? 'partial' : 'complete'
  const actualCutoff = cutoff || (lastEventAt !== null ? iso(lastEventAt) : generatedAt)
  const localTimezoneParts = localParts(firstEventAt ?? Date.parse(generatedAt), timeZone)
  const offsetMinutes = localTimezoneParts.offsetMinutes
  const formatOffset = `${offsetMinutes >= 0 ? '+' : '-'}${pad2(Math.floor(Math.abs(offsetMinutes) / 60))}:${pad2(Math.abs(offsetMinutes) % 60)}`
  const conversationUsage = finalizeUsagePurpose(usagePurposes.conversation)
  const compactionUsage = finalizeUsagePurpose(usagePurposes.compaction)
  const auxiliaryUsage = finalizeUsagePurpose(emptyUsagePurpose(), {
    unavailableReason: '会话日志未提供可独立核对的问答与辅助调用用量台账，不能按 0 或推算值展示。',
  })
  const combinedUsage = finalizeUsagePurpose(combineUsagePurpose(usagePurposes.conversation, usagePurposes.compaction))
  const allUsageComplete = combinedUsage.complete && auxiliaryUsage.complete
  const fee = { status: 'unknown', amount: null, reason: '缺少供应商账单、币种和计价依据；不按缓存或历史样例估算费用。' }

  return {
    schemaVersion: 1,
    sessionId,
    scope: {
      sessionId,
      timezone: timeZone,
      timezoneOffset: formatOffset,
      cutoff: actualCutoff,
      generatedAt,
      completeness,
      source: transcript.source || (transcript.sha256 ? 'session-transcript' : 'empty-session'),
      inheritedEventCount: Number.isInteger(inheritedEventCount) && inheritedEventCount >= 0 ? inheritedEventCount : 0,
      snapshotSha256: transcript.sha256 || null,
      sequenceBreaks,
      calculationErrors,
    },
    summary: {
      totalRecords: records.length,
      uniqueCalls: categoryCounts.call,
      autoMessages: categoryCounts.auto,
      clientMarks: categoryCounts.client,
      confirmedHumanMessages: categoryCounts['confirmed-human'],
      unknownMessages: categoryCounts.unknown,
      contextEvents,
      unclassifiedDelta: records.length - categoryCounts.call - categoryCounts.auto - categoryCounts.client,
      peakHour: peakBucket ? {
        key: peakBucket.key,
        label: peakBucket.label,
        startAt: peakBucket.startAt,
        endAt: peakBucket.endAt,
        count: peakBucket.count,
      } : null,
      categories: Object.entries(CATEGORY_LABELS).map(([key, label]) => ({
        key, label, count: categoryCounts[key] || 0,
      })),
    },
    times: {
      startAt: firstEventAt !== null ? iso(firstEventAt) : null,
      endAt: lastEventAt !== null ? iso(lastEventAt) : null,
      cutoff: actualCutoff,
    },
    dates,
    categories: Object.entries(CATEGORY_LABELS).map(([key, label]) => ({
      key, label, count: categoryCounts[key] || 0,
    })),
    buckets,
    minutes,
    records,
    usage: {
      capturedAt: generatedAt,
      cutoff: actualCutoff,
      boundary: '当前会话全部已记录事件；不按统计日期筛选',
      status: allUsageComplete ? 'complete' : (combinedUsage.modelCalls === 0 && combinedUsage.unknownCalls === 0 ? 'available' : 'partial'),
      modelCalls: combinedUsage.modelCalls,
      usageRows: combinedUsage.usageRows,
      unknownUsageCalls: combinedUsage.unknownCalls,
      auxiliaryCalls: null,
      complete: allUsageComplete,
      missingFields: combinedUsage.missingFields,
      inputTokens: combinedUsage.inputTokens,
      outputTokens: combinedUsage.outputTokens,
      cacheReadTokens: combinedUsage.cacheReadTokens,
      cacheWriteTokens: combinedUsage.cacheWriteTokens,
      totalTokens: combinedUsage.totalTokens,
      purposes: {
        all: {
          label: '全部已知用途',
          status: auxiliaryUsage.status === 'unavailable' && combinedUsage.status === 'complete' ? 'partial' : combinedUsage.status,
          reason: auxiliaryUsage.status === 'unavailable'
            ? '对话与压缩可核对；问答/辅助调用用量未知，未计入合计。'
            : combinedUsage.reason,
          modelCalls: combinedUsage.modelCalls,
          usageRows: combinedUsage.usageRows,
          unknownCalls: combinedUsage.unknownCalls,
          complete: allUsageComplete,
          missingFields: combinedUsage.missingFields,
          fields: combinedUsage.fields,
          inputTokens: combinedUsage.inputTokens,
          outputTokens: combinedUsage.outputTokens,
          cacheReadTokens: combinedUsage.cacheReadTokens,
          cacheWriteTokens: combinedUsage.cacheWriteTokens,
          totalTokens: combinedUsage.totalTokens,
          fee,
        },
        conversation: { ...conversationUsage, label: '对话', fee },
        compaction: { ...compactionUsage, label: '压缩', fee },
        auxiliary: { ...auxiliaryUsage, label: '问答/辅助', fee },
      },
      fee,
    },
  }
}

export function loadSessionLedger({
  dshHome,
  sessionId,
  sessionBlank = null,
  timeZone = FIXED_TIME_ZONE,
  now = () => new Date(),
}) {
  const transcriptPath = findSessionTranscript(dshHome, sessionId)
  if (!transcriptPath) {
    if (sessionBlank === true) {
      return {
        transcriptPath: '',
        ledger: buildSessionLedger({
          sessionId, events: [], transcript: { frames: 0, frameErrors: 0, parseErrors: 0 },
          timeZone, generatedAt: now().toISOString(),
        }),
      }
    }
    throw Object.assign(new Error('当前会话记录不存在或不可读取'), { code: 'session_ledger_unavailable' })
  }
  const decoded = decodeTranscriptFrames(transcriptPath)
  if (decoded.frameErrors > 0 && decoded.events.length === 0) {
    throw Object.assign(new Error('当前会话记录无法解码'), { code: 'session_ledger_corrupt' })
  }
  return {
    transcriptPath,
    ledger: buildSessionLedger({
      sessionId,
      events: decoded.events,
      transcript: decoded,
      timeZone,
      generatedAt: now().toISOString(),
    }),
  }
}

