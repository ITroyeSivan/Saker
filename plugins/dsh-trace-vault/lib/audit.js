import fs from 'node:fs'
import zlib from 'node:zlib'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const PLUGIN_PREFIXES = [
  'saker', 'auto-kickoff-', 'auto-advance-', 'atlas-nudge-', 'hunter-',
  'rtr-', 'refusal-guard-', 't2-task-',
]
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const sha = value => createHash('sha256').update(value).digest('hex')
const iso = value => {
  if (value === null || value === undefined || value === '') return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}
const beijing = value => {
  const date = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().replace('Z', '+08:00')
}
const textOfContent = content => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  const walk = blocks => {
    if (typeof blocks === 'string') { out.push(blocks); return }
    if (!Array.isArray(blocks)) return
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') out.push(block.text)
      else if (block.content) walk(block.content)
    }
  }
  walk(content)
  return out.join('\n')
}
const isPluginMessageId = id => {
  const value = String(id || '')
  return PLUGIN_PREFIXES.some(prefix => value.startsWith(prefix))
}

export function classifyMessageSource(message = {}) {
  const source = message?.source && typeof message.source === 'object' ? message.source : {}
  if (source.confirmedHuman === true || source.kind === 'human' || source.kind === 'confirmed-human') return 'confirmed-human'
  if (source.kind === 'user') {
    if (source.rpcId) return 'client'
    if (isPluginMessageId(message?.id)) return 'auto'
    return 'unknown'
  }
  if (source.kind) return 'auto'
  return 'unknown'
}

export function classifyTraceRow(row = {}) {
  const tool = String(row.tool || '')
  const recordType = row.record_type
    || (tool === '(intervention)' || tool === '(message)' ? 'message'
      : tool.startsWith('(') ? 'other' : 'call')
  let sourceKind = String(row.source_kind || '')
  if (recordType === 'message' && !sourceKind) {
    const id = String(row.source_id || row.id || '')
    const messageId = id.includes(':human:') ? id.split(':human:').pop() : id
    if (isPluginMessageId(messageId)) sourceKind = 'auto'
    else if (UUID_RE.test(messageId)) sourceKind = 'client'
    else sourceKind = 'unknown'
  }
  return {
    ...row,
    recordType,
    sourceKind: sourceKind || (recordType === 'call' ? 'call' : 'unknown'),
    callId: recordType === 'call' ? String(row.id || '') : '',
    callKey: recordType === 'call'
      ? (String(row.id || '').startsWith(String(row.session_id || '') + ':')
        ? String(row.id).slice(String(row.session_id || '').length + 1) : String(row.id || ''))
      : '',
    messageId: recordType === 'message'
      ? String(row.source_id || (String(row.id || '').includes(':human:') ? String(row.id).split(':human:').pop() : row.id || ''))
      : '',
  }
}

export function readTraceRows(dbPath, sessionId = '') {
  if (!dbPath || !fs.existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='traces'").get()
    if (!table) return []
    const columns = new Set(db.prepare('PRAGMA table_info(traces)').all().map(row => row.name))
    const wanted = ['id', 'session_id', 'mode', 'tool', 'args', 'result', 'is_error', 'outcome', 'dur_ms', 'last_seen', 'created_at',
      'record_type', 'source_kind', 'source_id', 'source_meta', 'result_event_count', 'result_ids']
    const select = wanted.filter(name => columns.has(name)).join(',')
    const rows = sessionId
      ? db.prepare(`SELECT ${select} FROM traces WHERE session_id=? ORDER BY created_at, rowid`).all(String(sessionId))
      : db.prepare(`SELECT ${select} FROM traces ORDER BY created_at, rowid`).all()
    return rows.map(row => ({ ...row }))
  } finally {
    try { db.close() } catch { /* read-only handle */ }
  }
}

export function readTraceCorrections(dbPath, sessionId = '') {
  if (!dbPath || !fs.existsSync(dbPath)) return []
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='trace_corrections'").get()
    if (!table) return []
    const rows = sessionId
      ? db.prepare('SELECT * FROM trace_corrections WHERE session_id=? ORDER BY created_at, id').all(String(sessionId))
      : db.prepare('SELECT * FROM trace_corrections ORDER BY created_at, id').all()
    return rows.map(row => ({
      id: row.id, sessionId: row.session_id, claim: row.claim, original: row.original,
      corrected: row.corrected, reason: row.reason, source: row.source,
      status: row.status, evidence: row.evidence, createdAt: row.created_at,
    }))
  } finally {
    try { db.close() } catch { /* read-only handle */ }
  }
}

export function readTranscriptSummary(filePath, { claims = [] } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return null
  const buffer = fs.readFileSync(filePath)
  const positions = []
  let cursor = 0
  while ((cursor = buffer.indexOf(ZSTD_MAGIC, cursor)) >= 0) {
    positions.push(cursor)
    cursor += ZSTD_MAGIC.length
  }
  const claimMatches = Object.fromEntries(claims.map(claim => [String(claim.id || claim.text), 0]))
  const origins = { auto: 0, client: 0, confirmedHuman: 0, unknown: 0 }
  const calls = []
  const callIds = new Set()
  const resultIds = new Map()
  const resultCallCounts = new Map()
  const resultCallIds = new Set()
  let frames = 0, lines = 0, decodeErrors = 0, parseErrors = 0, sequenceBreaks = 0
  let turns = 0, userMessages = 0, assistantMessages = 0, callEvents = 0, resultEvents = 0
  let previousSeq = null, startTime = null, endTime = null
  let sessionCreatedAt = null
  for (let index = 0; index < positions.length; index += 1) {
    const end = index + 1 < positions.length ? positions[index + 1] : buffer.length
    let text
    try {
      text = zlib.zstdDecompressSync(buffer.subarray(positions[index], end)).toString('utf8')
      frames += 1
    } catch {
      decodeErrors += 1
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      lines += 1
      let event
      try { event = JSON.parse(line) } catch { parseErrors += 1; continue }
      if (Number.isFinite(Number(event.seq))) {
        const seq = Number(event.seq)
        if (previousSeq !== null && seq <= previousSeq) sequenceBreaks += 1
        previousSeq = seq
      }
      const time = Number.isFinite(Number(event.time)) ? Number(event.time) : null
      if (event.type === 'session' && Number.isFinite(Number(event.createdAt))) {
        sessionCreatedAt = Number(event.createdAt)
        if (startTime === null || sessionCreatedAt < startTime) startTime = sessionCreatedAt
      }
      if (time !== null) {
        if (startTime === null || time < startTime) startTime = time
        if (endTime === null || time > endTime) endTime = time
      }
      if (event.type === 'turn/start') turns += 1
      if (event.type === 'user/message') {
        userMessages += 1
        const kind = classifyMessageSource(event.data || {})
        if (kind === 'confirmed-human') origins.confirmedHuman += 1
        else if (kind === 'client') origins.client += 1
        else if (kind === 'auto') origins.auto += 1
        else origins.unknown += 1
      }
      if (event.type === 'assistant/message') {
        assistantMessages += 1
        const textValue = textOfContent(event.data?.message?.content ?? event.data?.content)
        for (const claim of claims) {
          const id = String(claim.id || claim.text)
          if (claim.text && textValue.includes(String(claim.text))) claimMatches[id] += 1
        }
      }
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        const data = event.data || {}
        const callId = String(data.callId || data.subCallId || '')
        if (!callId) continue
        callEvents += 1
        callIds.add(callId)
        calls.push({ id: callId, name: String(data.name || ''), time })
      }
      if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
        const data = event.data || {}
        const message = data.message || {}
        const callId = String(data.subCallId || message.source?.callId || message.toolCallId
          || (Array.isArray(message.content) ? message.content.find(block => typeof block?.toolCallId === 'string')?.toolCallId : '') || '')
        const resultId = String(message.id || data.resultId || `${callId}:${event.seq ?? lines}`)
        resultEvents += 1
        resultIds.set(resultId, (resultIds.get(resultId) || 0) + 1)
        if (callId) {
          resultCallIds.add(callId)
          resultCallCounts.set(callId, (resultCallCounts.get(callId) || 0) + 1)
        }
      }
    }
  }
  const duplicateResultIds = [...resultIds.entries()].filter(([, count]) => count > 1).map(([id, count]) => ({ id, count }))
  const callsWithMultipleResults = [...resultCallCounts.entries()].filter(([, count]) => count > 1).map(([id, count]) => ({ id, count }))
  return {
    path: filePath,
    bytes: buffer.length,
    sha256: sha(buffer),
    frames,
    lines,
    events: lines,
    decodeErrors,
    parseErrors,
    sequenceBreaks,
    turns,
    userMessages,
    assistantMessages,
    origins,
    callEvents,
    resultEvents,
    uniqueResultIds: resultIds.size,
    duplicateResultIds,
    callsWithMultipleResults,
    calls,
    callIds: [...callIds],
    resultCallIds: [...resultCallIds],
    claimMatches,
    startTime,
    endTime,
    startAt: iso(startTime),
    endAt: iso(endTime),
    startBeijing: beijing(startTime),
    endBeijing: beijing(endTime),
  }
}

function parseTime(value) {
  if (Number.isFinite(Number(value))) return Number(value)
  const raw = String(value || '').trim()
  if (!raw) return null
  const date = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z')
  return Number.isFinite(date.getTime()) ? date.getTime() : null
}

function versionSegments(callTimes, observations = []) {
  const sorted = observations.map(item => ({
    ...item,
    at: parseTime(item.installedAt || item.at || item.time),
  })).filter(item => item.at !== null).sort((a, b) => a.at - b.at)
  const segments = new Map()
  let unknown = 0
  for (const call of callTimes) {
    const at = parseTime(call.time)
    if (at === null) { unknown += 1; continue }
    let chosen = null
    for (const observation of sorted) {
      if (observation.at <= at) chosen = observation
      else break
    }
    if (!chosen) { unknown += 1; continue }
    const key = [chosen.version || '', chosen.buildId || ''].join('|')
    if (!segments.has(key)) segments.set(key, {
      version: chosen.version || '', buildId: chosen.buildId || '',
      installedAt: iso(chosen.at), installedAtBeijing: beijing(chosen.at),
      calls: 0, first: null, last: null, basis: 'segmented-indirect',
    })
    const segment = segments.get(key)
    segment.calls += 1
    if (segment.first === null || at < segment.first) segment.first = at
    if (segment.last === null || at > segment.last) segment.last = at
  }
  const rows = [...segments.values()].map(segment => ({
    ...segment,
    first: iso(segment.first), last: iso(segment.last),
    firstBeijing: beijing(segment.first), lastBeijing: beijing(segment.last),
  })).sort((a, b) => (parseTime(a.installedAt) || 0) - (parseTime(b.installedAt) || 0))
  const distinctBuilds = new Set(rows.map(row => row.buildId).filter(Boolean))
  return {
    basis: sorted.length ? 'segmented-indirect' : 'unknown',
    singleBuild: null,
    segments: rows,
    unknownCalls: unknown,
    distinctBuilds: distinctBuilds.size,
    note: '按安装观察与调用时间推定区段；缺少逐事件构建绑定时，整场单一构建保持 null。',
  }
}

function categoryCounts(callRows, mapping) {
  const byTool = new Map()
  for (const row of callRows) byTool.set(String(row.tool || ''), (byTool.get(String(row.tool || '')) || 0) + 1)
  if (Array.isArray(mapping) && mapping.length) {
    const rows = mapping.map(item => {
      const tools = Array.isArray(item.tools) ? item.tools.map(String) : [String(item.tool || item.name || '')]
      const count = tools.reduce((sum, tool) => sum + (byTool.get(tool) || 0), 0)
      return { name: String(item.name || tools.join('+')), tools, count }
    })
    const listedTotal = rows.reduce((sum, row) => sum + row.count, 0)
    return { rows, listedTotal, otherTotal: callRows.length - listedTotal, total: callRows.length }
  }
  const rows = [...byTool.entries()].sort((a, b) => b[1] - a[1]).slice(0, 13)
    .map(([tool, count]) => ({ name: tool, tools: [tool], count }))
  const listedTotal = rows.reduce((sum, row) => sum + row.count, 0)
  return { rows, listedTotal, otherTotal: callRows.length - listedTotal, total: callRows.length }
}

function normalizeCorrections(corrections = []) {
  const seen = new Set()
  const out = []
  for (const item of Array.isArray(corrections) ? corrections : []) {
    const id = String(item?.id || item?.claim || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({
      id,
      claim: String(item.claim || ''),
      original: String(item.original || ''),
      corrected: String(item.corrected || ''),
      reason: String(item.reason || ''),
      source: String(item.source || ''),
      status: String(item.status || 'corrected'),
      evidence: String(item.evidence || ''),
      createdAt: iso(item.createdAt || new Date()),
    })
  }
  return out
}

function evaluateClaims(claims = [], transcript = null) {
  return (Array.isArray(claims) ? claims : []).map(claim => {
    const id = String(claim.id || claim.text || '')
    const assistantMentions = transcript?.claimMatches?.[id] || 0
    const toolNames = new Set([
      ...(Array.isArray(claim.toolNames) ? claim.toolNames.map(String) : []),
      ...(claim.capability ? [String(claim.capability)] : []),
    ])
    const toolMatches = transcript ? transcript.calls.filter(call => toolNames.has(call.name)).length : 0
    const evidenceIds = Array.isArray(claim.evidenceCallIds) ? claim.evidenceCallIds.map(String) : []
    const evidenceMatched = evidenceIds.length > 0 && transcript
      ? evidenceIds.filter(idValue => transcript.calls.some(call => call.id === idValue)).length
      : 0
    const contributed = assistantMentions > 0 && evidenceMatched > 0
    return {
      id,
      claim: String(claim.text || ''),
      capability: String(claim.capability || ''),
      assistantMentions,
      toolMatches,
      evidenceMatched,
      contributed,
      status: contributed ? 'contributed' : 'unproven',
      conclusion: contributed
        ? '存在已核实的对应调用与产物引用，可归因于本次贡献。'
        : '所核主会话未见对应显式调用，预置能力贡献未证实。',
    }
  })
}

export function buildTraceAudit({ rows = [], transcript = null, sessionId = '', context = {} } = {}) {
  const scopedRows = sessionId ? rows.filter(row => String(row.session_id || '') === String(sessionId)) : rows
  const classified = scopedRows.map(classifyTraceRow)
  const callRows = classified.filter(row => row.recordType === 'call')
  const messageRows = classified.filter(row => row.recordType === 'message')
  const otherRows = classified.filter(row => row.recordType === 'other')
  const uniqueCalls = new Set(callRows.map(row => row.callKey)).size
  const terminalCalls = callRows.filter(row => row.outcome !== 'running').length
  const runningCalls = callRows.filter(row => row.outcome === 'running').length
  const callOutcomes = { ok: 0, blocked: 0, error: 0, interrupted: 0, running: 0 }
  for (const row of callRows) if (Object.prototype.hasOwnProperty.call(callOutcomes, row.outcome)) callOutcomes[row.outcome] += 1
  const successRate = terminalCalls > 0 ? Math.round((callOutcomes.ok / terminalCalls) * 1000) / 10 : null
  const messageOrigins = { auto: 0, client: 0, confirmedHuman: 0, unknown: 0 }
  for (const row of messageRows) {
    if (row.sourceKind === 'confirmed-human') messageOrigins.confirmedHuman += 1
    else if (row.sourceKind === 'client') messageOrigins.client += 1
    else if (row.sourceKind === 'auto') messageOrigins.auto += 1
    else messageOrigins.unknown += 1
  }
  const traceCallIds = new Set(callRows.map(row => row.callKey))
  const transcriptCallIds = new Set(transcript?.callIds || [])
  const traceOnly = transcript ? [...traceCallIds].filter(id => !transcriptCallIds.has(id)) : []
  const sessionOnly = transcript ? [...transcriptCallIds].filter(id => !traceCallIds.has(id)) : []
  const transcriptCallMap = new Map((transcript?.calls || []).map(call => [call.id, call]))
  const toolNameMismatch = transcript
    ? callRows.filter(row => transcriptCallMap.has(row.callKey) && transcriptCallMap.get(row.callKey).name !== String(row.tool || '')).length
    : null
  const resultCallIds = new Set(transcript?.resultCallIds || [])
  const noResult = transcript ? [...transcriptCallIds].filter(id => !resultCallIds.has(id)).length : null
  const orphanResults = transcript ? [...resultCallIds].filter(id => !transcriptCallIds.has(id)).length : null
  const results = transcript ? {
    available: true,
    events: transcript.resultEvents,
    uniqueIds: transcript.uniqueResultIds,
    duplicateIds: transcript.duplicateResultIds,
    callsWithMultipleResults: transcript.callsWithMultipleResults,
    missingForCalls: noResult,
    orphanForCalls: orphanResults,
    traceOnly,
    sessionOnly,
    toolNameMismatch,
    completeness: transcript.decodeErrors + transcript.parseErrors + transcript.sequenceBreaks > 0 ? 'partial' : 'complete',
  } : {
    available: false,
    completeness: 'unknown',
    reason: '未提供会话原始事件档案；只能核对过程库单源。',
  }
  const callTimes = transcript?.calls?.length
    ? transcript.calls.map(call => ({ id: call.id, name: call.name, time: call.time }))
    : callRows.map(row => ({ id: row.callKey, name: String(row.tool || ''), time: parseTime(row.created_at) }))
  const versions = versionSegments(callTimes, context.versionObservations || [])
  const claims = evaluateClaims(context.claims || [], transcript)
  const categories = categoryCounts(callRows, context.categoryMapping)
  const snapshot = transcript ? {
    path: transcript.path,
    bytes: transcript.bytes,
    sha256: transcript.sha256,
    frames: transcript.frames,
    lines: transcript.lines,
    events: transcript.events,
    startAt: transcript.startAt,
    endAt: transcript.endAt,
    startBeijing: transcript.startBeijing,
    endBeijing: transcript.endBeijing,
    cutoff: context.snapshot?.cutoff || transcript.endBeijing,
    timezone: 'Asia/Shanghai',
    utcOffset: '+08:00',
    oldPrefixBytes: Number.isFinite(Number(context.snapshot?.oldPrefixBytes)) ? Number(context.snapshot.oldPrefixBytes) : null,
    oldPrefixSha256: String(context.snapshot?.oldPrefixSha256 || ''),
    oldPrefixMatches: null,
    appendedEvents: null,
    appendedCalls: null,
  } : null
  if (snapshot && snapshot.oldPrefixBytes !== null) {
    const prefix = fs.readFileSync(transcript.path).subarray(0, snapshot.oldPrefixBytes)
    snapshot.oldPrefixMatches = snapshot.oldPrefixSha256 ? sha(prefix) === snapshot.oldPrefixSha256 : null
    if (Number.isFinite(Number(context.snapshot?.oldEventCount))) snapshot.appendedEvents = transcript.events - Number(context.snapshot.oldEventCount)
    if (Number.isFinite(Number(context.snapshot?.oldCallCount))) snapshot.appendedCalls = transcript.callEvents - Number(context.snapshot.oldCallCount)
  }
  const corrections = normalizeCorrections(context.corrections || [])
  const completeness = transcript
    ? (transcript.decodeErrors + transcript.parseErrors + transcript.sequenceBreaks > 0 ? 'partial' : 'complete')
    : 'trace-only'
  const units = {
    rawRows: { value: scopedRows.length, unit: '行', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    uniqueCalls: { value: uniqueCalls, unit: '次唯一调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    terminalCalls: { value: terminalCalls, unit: '次已终结调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    runningCalls: { value: runningCalls, unit: '次运行中调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    messageMarkers: { value: messageRows.length, unit: '条消息标记', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    evidenceFiles: { value: transcript ? 1 : 0, unit: '份会话档案', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    operations: { value: callRows.length, unit: '次工具调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    mergedIssues: { value: null, unit: '个归并问题', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness, note: '未提供归并问题清单，保持未知。' },
    reviewedConclusions: { value: null, unit: '条独立审核结论', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness, note: '未提供独立审核结论，保持未评估。' },
  }
  const projection = {
    scope: String(context.scope || (String(sessionId).startsWith('session-586a8bd0') ? 'session-586a8bd0' : sessionId || 'all')),
    rows: scopedRows.length,
    uniqueCalls,
    terminalCalls,
    running: runningCalls,
    taggedMessages: messageRows.length,
    automaticMessages: messageOrigins.auto,
    clientTaggedMessages: messageOrigins.client,
    confirmedHumanCount: messageOrigins.confirmedHuman > 0 ? messageOrigins.confirmedHuman : null,
    resultEvents: transcript?.resultEvents ?? null,
    uniqueResultIds: transcript?.uniqueResultIds ?? null,
    listedCalls: categories.listedTotal,
    otherCalls: categories.otherTotal,
    versionBasis: versions.basis,
    singleBuild: versions.singleBuild,
    attribution: claims.some(claim => claim.contributed) ? 'confirmed' : 'unproven',
    qualityClaim: String(context.qualityClaim || 'not-assessed'),
    archiveSha256: transcript?.sha256 || '',
    candidateBuild: String(context.candidateBuild || ''),
    candidateClientSha256: String(context.candidateClientSha256 || ''),
  }
  const audit = {
    schema: 'saker.trace-audit/1',
    scope: {
      sessionId: String(sessionId || ''),
      cutoff: snapshot?.cutoff || null,
      timezone: 'Asia/Shanghai',
      utcOffset: '+08:00',
      completeness,
      privacy: '仅输出计数、哈希、工具名与安全标识；不输出参数、响应正文、凭据或原始消息文本。',
    },
    units,
    summary: {
      rawRows: scopedRows.length,
      uniqueCalls,
      terminalCalls,
      runningCalls,
      messageRows: messageRows.length,
      otherRows: otherRows.length,
      calls: { ...callOutcomes, successRate },
      messages: {
        total: messageRows.length,
        auto: messageOrigins.auto,
        client: messageOrigins.client,
        confirmedHuman: messageOrigins.confirmedHuman > 0 ? messageOrigins.confirmedHuman : null,
        unknown: messageOrigins.unknown,
        note: '客户端请求标记不能单独证明真人操作；无法独立核实的人工次数保持 null。',
      },
      results,
      versions,
      claims,
      categories,
      snapshot,
      corrections,
    },
    projection,
  }
  audit.markdown = renderAuditMarkdown(audit)
  return audit
}

export function renderAuditMarkdown(audit) {
  const s = audit.summary
  const lines = [
    '# Saker 过程审计报告',
    '',
    '- 范围：' + (audit.scope.sessionId || '全部会话'),
    '- 截止：' + (audit.scope.cutoff || '未提供'),
    '- 时区：' + audit.scope.timezone + '（' + audit.scope.utcOffset + '）',
    '- 完整性：' + audit.scope.completeness,
    '- 隐私：' + audit.scope.privacy,
    '',
    '## A01 记录与调用分母',
    '',
    '| 指标 | 数值 | 单位 |',
    '|---|---:|---|',
    '| 原始行 | ' + s.rawRows + ' | 行 |',
    '| 唯一调用 | ' + s.uniqueCalls + ' | 次 |',
    '| 已终结调用 | ' + s.terminalCalls + ' | 次 |',
    '| 运行中调用 | ' + s.runningCalls + ' | 次 |',
    '| 消息标记 | ' + s.messageRows + ' | 条 |',
    '| 其他记录 | ' + s.otherRows + ' | 条 |',
    '| 调用成功率 | ' + (s.calls.successRate === null ? '不可用' : s.calls.successRate + '%') + ' | 已终结调用 |',
    '',
    '## A02 消息来源',
    '',
    '- 自动消息：' + s.messages.auto,
    '- 客户端提交：' + s.messages.client,
    '- 已确认人工：' + (s.messages.confirmedHuman === null ? '未核实（null）' : s.messages.confirmedHuman),
    '- 未知来源：' + s.messages.unknown,
    '- 说明：' + s.messages.note,
    '',
    '## A03 双源事件核对',
    '',
  ]
  if (s.results.available) {
    lines.push(
      '- 结果事件：' + s.results.events,
      '- 唯一结果 ID：' + s.results.uniqueIds,
      '- 重复结果 ID：' + s.results.duplicateIds.length,
      '- 多次结果的调用：' + s.results.callsWithMultipleResults.length,
      '- 缺结果调用：' + s.results.missingForCalls,
      '- 孤立结果：' + s.results.orphanForCalls,
      '- 过程库独有调用：' + s.results.traceOnly.length,
      '- 原始事件独有调用：' + s.results.sessionOnly.length,
      '- 工具名差异：' + s.results.toolNameMismatch,
      '- 核对完整性：' + s.results.completeness,
    )
  } else lines.push('- ' + s.results.reason)
  lines.push('', '## A04 版本区段', '', '- 依据：' + s.versions.basis, '- 整场单一构建：' + (s.versions.singleBuild === null ? 'null（未证实）' : s.versions.singleBuild), '- 说明：' + s.versions.note, '')
  for (const segment of s.versions.segments) {
    lines.push('- ' + (segment.version || '未知版本') + ' / ' + (segment.buildId || '未知构建') + '：' + segment.calls + ' 次调用' +
      (segment.firstBeijing ? '（' + segment.firstBeijing + ' 至 ' + segment.lastBeijing + '）' : ''))
  }
  if (s.versions.unknownCalls) lines.push('- 无法归属：' + s.versions.unknownCalls + ' 次')
  lines.push('', '## A05 能力归因', '')
  if (!s.claims.length) lines.push('- 未提供待核主张。')
  for (const claim of s.claims) {
    lines.push('- ' + claim.claim + '：' + claim.conclusion + '（助手提及 ' + claim.assistantMentions + ' 条，工具命中 ' + claim.toolMatches + ' 次，证据引用命中 ' + claim.evidenceMatched + ' 个）')
  }
  lines.push('', '## A06 单位与类别', '')
  for (const [key, item] of Object.entries(audit.units)) {
    lines.push('- ' + key + '：' + (item.value === null ? '未知' : item.value) + ' ' + item.unit + (item.note ? '（' + item.note + '）' : ''))
  }
  lines.push('- 已列类别合计：' + s.categories.listedTotal + '；其他类别：' + s.categories.otherTotal + '；总数：' + s.categories.total)
  for (const row of s.categories.rows) lines.push('  - ' + row.name + '：' + row.count)
  lines.push('', '## A07 快照与增量', '')
  if (s.snapshot) {
    lines.push(
      '- 文件字节：' + s.snapshot.bytes,
      '- 文件 SHA-256：' + s.snapshot.sha256,
      '- 帧 / 行：' + s.snapshot.frames + ' / ' + s.snapshot.lines,
      '- 起止（UTC）：' + (s.snapshot.startAt || '未知') + ' 至 ' + (s.snapshot.endAt || '未知'),
      '- 起止（北京时间）：' + (s.snapshot.startBeijing || '未知') + ' 至 ' + (s.snapshot.endBeijing || '未知'),
      '- 旧前缀字节：' + (s.snapshot.oldPrefixBytes === null ? '未提供' : s.snapshot.oldPrefixBytes),
      '- 旧前缀摘要一致：' + (s.snapshot.oldPrefixMatches === null ? '未核对' : s.snapshot.oldPrefixMatches),
      '- 新增事件：' + (s.snapshot.appendedEvents === null ? '未知' : s.snapshot.appendedEvents),
      '- 新增调用：' + (s.snapshot.appendedCalls === null ? '未知' : s.snapshot.appendedCalls),
    )
  } else lines.push('- 未提供会话原始事件档案。')
  lines.push('', '## A09 更正记录', '')
  if (!s.corrections.length) lines.push('- 暂无更正记录。')
  for (const correction of s.corrections) {
    lines.push('- ' + correction.claim + '：' + correction.original + ' → ' + correction.corrected + '；原因：' + correction.reason + '；来源：' + correction.source)
  }
  lines.push('', '## A10 证据边界', '', '- 本报告由只读过程库与原始会话档案生成；不修改原始记录。', '- 缺少原始事件、版本观察或独立审核时，对应字段保持未知或 null。')
  return lines.join('\n')
}

export function auditTraceSession({ dbPath, transcriptPath = '', sessionId = '', context = {} } = {}) {
  const rows = readTraceRows(dbPath, sessionId)
  const transcript = transcriptPath ? readTranscriptSummary(transcriptPath, { claims: context.claims || [] }) : null
  const storedCorrections = readTraceCorrections(dbPath, sessionId)
  const mergedContext = {
    ...context,
    corrections: [...storedCorrections, ...(Array.isArray(context.corrections) ? context.corrections : [])],
  }
  return buildTraceAudit({ rows, transcript, sessionId, context: mergedContext })
}
