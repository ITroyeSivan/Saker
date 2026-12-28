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
function readFilePrefix(filePath, length) {
  const fd = fs.openSync(filePath, 'r')
  try {
    if (length <= 0) return Buffer.alloc(0)
    const out = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const read = fs.readSync(fd, out, offset, length - offset, offset)
      if (!read) break
      offset += read
    }
    return offset === length ? out : out.subarray(0, offset)
  } finally {
    try { fs.closeSync(fd) } catch { /* prefix handle */ }
  }
}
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
const canonicalJson = value => {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  return JSON.stringify(value ?? null)
}

export function classifyMessageSource(message = {}) {
  const source = message?.source && typeof message.source === 'object' ? message.source : {}
  const kind = typeof source.kind === 'string' ? source.kind.trim().toLowerCase() : ''
  const id = String(message?.id || '')
  const pluginId = isPluginMessageId(id)
  if (source.confirmedHuman === true) {
    if (pluginId) return 'unknown'
    if (kind && !['user', 'human', 'confirmed-human'].includes(kind)) return 'unknown'
    return 'confirmed-human'
  }
  if (!kind) return 'unknown'
  if (kind === 'human' || kind === 'confirmed-human') return pluginId ? 'unknown' : 'confirmed-human'
  if (kind === 'user') {
    if (pluginId) return source.rpcId ? 'unknown' : 'auto'
    if (source.rpcId) return UUID_RE.test(id) ? 'client' : 'unknown'
    return 'unknown'
  }
  if (['assistant', 'tool', 'model'].includes(kind)) return 'unknown'
  if (UUID_RE.test(id)) return 'unknown'
  return 'auto'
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
    const parseList = value => {
      try {
        const parsed = JSON.parse(String(value || '[]'))
        return Array.isArray(parsed) ? parsed.map(String) : []
      } catch { return [] }
    }
    return rows.map(row => ({
      id: row.id, sessionId: row.session_id, claim: row.claim, original: row.original,
      corrected: row.corrected, reason: row.reason, source: row.source,
      status: row.status, evidence: row.evidence, createdAt: row.created_at,
      originalLocation: String(row.original_location || ''),
      version: String(row.source_version || ''),
      originalValue: String(row.original_value ?? row.original ?? ''),
      correctedValue: String(row.corrected_value ?? row.corrected ?? ''),
      unverifiedChannels: parseList(row.unverified_channels),
      searchedSources: parseList(row.searched_sources),
      verification: String(row.verification || ''),
      requiresCheck: Number(row.requires_check || 0) === 1,
    }))
  } finally {
    try { db.close() } catch { /* read-only handle */ }
  }
}

export function readTranscriptSummary(filePath, { claims = [], maxBytes = null } = {}) {
  if (!filePath || !fs.existsSync(filePath)) return null
  const sourceTotalBytes = fs.statSync(filePath).size
  const requested = Number(maxBytes)
  const usePrefix = Number.isFinite(requested) && requested > 0 && Math.floor(requested) < sourceTotalBytes
  const prefixBytes = usePrefix ? Math.floor(requested) : sourceTotalBytes
  let buffer
  if (usePrefix) {
    const fd = fs.openSync(filePath, 'r')
    try {
      buffer = Buffer.alloc(prefixBytes)
      let offset = 0
      while (offset < prefixBytes) {
        const read = fs.readSync(fd, buffer, offset, prefixBytes - offset, offset)
        if (!read) break
        offset += read
      }
      if (offset < prefixBytes) buffer = buffer.subarray(0, offset)
    } finally {
      try { fs.closeSync(fd) } catch { /* prefix handle */ }
    }
  } else {
    buffer = fs.readFileSync(filePath)
  }
  let prefixBoundary = !usePrefix
  if (usePrefix) {
    const probeFd = fs.openSync(filePath, 'r')
    try {
      const probe = Buffer.alloc(4)
      const read = fs.readSync(probeFd, probe, 0, 4, prefixBytes)
      prefixBoundary = read === 4 && probe.equals(ZSTD_MAGIC)
    } finally {
      try { fs.closeSync(probeFd) } catch { /* prefix probe */ }
    }
  }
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
  const resultPayloads = new Map()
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
        calls.push({ id: callId, name: String(data.name || ''), time, instanceId: String(data.instanceId || data.instance || '') })
      }
      if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
        const data = event.data || {}
        const message = data.message || {}
        const callId = String(data.subCallId || message.source?.callId || message.toolCallId
          || (Array.isArray(message.content) ? message.content.find(block => typeof block?.toolCallId === 'string')?.toolCallId : '') || '')
        const resultId = String(message.id || data.resultId || `${callId}:${event.seq ?? lines}`)
        resultEvents += 1
        resultIds.set(resultId, (resultIds.get(resultId) || 0) + 1)
        const payloadDigest = sha(canonicalJson({
          content: message.content ?? data.content ?? null,
          error: message.error ?? data.error ?? null,
          isError: message.isError ?? data.isError ?? null,
          result: data.result ?? message.result ?? null,
        }))
        if (!resultPayloads.has(resultId)) resultPayloads.set(resultId, new Set())
        resultPayloads.get(resultId).add(payloadDigest)
        if (callId) {
          resultCallIds.add(callId)
          resultCallCounts.set(callId, (resultCallCounts.get(callId) || 0) + 1)
        }
      }
    }
  }
  if (usePrefix && !prefixBoundary && decodeErrors === 0) decodeErrors += 1
  const duplicateResultIds = [...resultIds.entries()].filter(([, count]) => count > 1).map(([id, count]) => ({ id, count }))
  const callsWithMultipleResults = [...resultCallCounts.entries()].filter(([, count]) => count > 1).map(([id, count]) => ({ id, count }))
  const resultConflicts = [...resultPayloads.entries()]
    .filter(([, payloads]) => payloads.size > 1)
    .map(([id, payloads]) => ({ id, variants: payloads.size }))
  return {
    path: filePath,
    bytes: buffer.length,
    sha256: sha(buffer),
    sourceTotalBytes,
    prefixBytes: buffer.length,
    prefixMode: usePrefix ? 'frozen-prefix' : 'full',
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
    resultConflicts,
    resultConflictCount: resultConflicts.length,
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
  const textOrNull = value => typeof value === 'string' && value.trim() ? value.trim() : null
  const isoOrNull = value => {
    if (typeof value !== 'string' || !value.trim()) return null
    const date = new Date(value.trim())
    return Number.isFinite(date.getTime()) ? date.toISOString() : null
  }
  const parsed = (Array.isArray(observations) ? observations : []).map(item => {
    const instanceId = textOrNull(item?.instanceId)
    return {
      ...item,
      instanceIdKey: instanceId || 'default',
      instanceId,
      hostVersion: textOrNull(item?.hostVersion),
      pluginVersion: textOrNull(item?.pluginVersion),
      clientSha256: textOrNull(item?.clientSha256),
      observedAt: isoOrNull(item?.observedAt),
      at: parseTime(item?.installedAt || item?.at || item?.time),
    }
  })
  const ignoredObservations = parsed.filter(item => item.at === null).length
  const sorted = parsed.filter(item => item.at !== null).sort((a, b) => a.at - b.at)
  const byInstance = new Map()
  for (const observation of sorted) {
    const list = byInstance.get(observation.instanceIdKey) || []
    list.push(observation)
    byInstance.set(observation.instanceIdKey, list)
  }
  const latestForInstance = (instanceId, at) => {
    const list = byInstance.get(instanceId) || []
    let chosen = null
    for (const observation of list) {
      if (observation.at <= at) chosen = observation
      else break
    }
    return chosen
  }
  const buildKey = observation => [observation.version || '', observation.buildId || ''].join('|')
  const singleOrNull = values => values.size === 1 ? [...values][0] : null
  const segments = new Map()
  const segmentMeta = new Map()
  const remember = (key, observation) => {
    if (!segmentMeta.has(key)) segmentMeta.set(key, {
      instances: new Set(), hostVersions: new Set(), pluginVersions: new Set(),
      clients: new Set(), observedAts: new Set(),
    })
    const meta = segmentMeta.get(key)
    if (observation.instanceId) meta.instances.add(observation.instanceId)
    if (observation.hostVersion) meta.hostVersions.add(observation.hostVersion)
    if (observation.pluginVersion) meta.pluginVersions.add(observation.pluginVersion)
    if (observation.clientSha256) meta.clients.add(observation.clientSha256)
    if (observation.observedAt) meta.observedAts.add(observation.observedAt)
  }
  let unknown = 0
  let ambiguousCalls = 0
  for (const call of callTimes) {
    const at = parseTime(call.time)
    if (at === null) { unknown += 1; continue }
    const callInstance = String(call.instanceId || '')
    let chosen = null
    let related = []
    if (callInstance) {
      chosen = latestForInstance(callInstance, at)
    } else {
      const active = []
      for (const instanceId of byInstance.keys()) {
        const observation = latestForInstance(instanceId, at)
        if (observation) active.push(observation)
      }
      const keys = [...new Set(active.map(buildKey))]
      if (keys.length > 1) {
        ambiguousCalls += 1
        unknown += 1
        continue
      }
      chosen = active[0] || null
      if (keys.length === 1) related = active
    }
    if (!chosen) { unknown += 1; continue }
    const key = buildKey(chosen)
    if (!segments.has(key)) segments.set(key, {
      version: chosen.version || '', buildId: chosen.buildId || '',
      installedAt: iso(chosen.at), installedAtBeijing: beijing(chosen.at),
      calls: 0, first: null, last: null, basis: 'segmented-indirect',
    })
    const segment = segments.get(key)
    for (const observation of related.length ? related : [chosen]) remember(key, observation)
    segment.calls += 1
    if (segment.first === null || at < segment.first) segment.first = at
    if (segment.last === null || at > segment.last) segment.last = at
  }
  const rows = [...segments.entries()].map(([key, segment]) => {
    const meta = segmentMeta.get(key) || {
      instances: new Set(), hostVersions: new Set(), pluginVersions: new Set(),
      clients: new Set(), observedAts: new Set(),
    }
    return {
      ...segment,
      instanceId: singleOrNull(meta.instances),
      hostVersion: singleOrNull(meta.hostVersions),
      pluginVersion: singleOrNull(meta.pluginVersions),
      clientSha256: singleOrNull(meta.clients),
      observedAt: singleOrNull(meta.observedAts),
      first: iso(segment.first), last: iso(segment.last),
      firstBeijing: beijing(segment.first), lastBeijing: beijing(segment.last),
    }
  }).sort((a, b) => (parseTime(a.installedAt) || 0) - (parseTime(b.installedAt) || 0))
  const distinctBuilds = new Set(rows.map(row => row.buildId).filter(Boolean))
  return {
    basis: sorted.length ? 'segmented-indirect' : 'unknown',
    singleBuild: null,
    segments: rows,
    unknownCalls: unknown,
    ambiguousCalls,
    ignoredObservations,
    distinctBuilds: distinctBuilds.size,
    note: '按安装观察与调用时间推定区段；并行实例无法唯一归属时保持未知；缺少逐事件构建绑定时，整场单一构建保持 null。',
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
  const listOf = value => {
    if (Array.isArray(value)) return value.map(String).filter(Boolean)
    if (typeof value === 'string' && value.trim()) return [value.trim()]
    return []
  }
  for (const item of Array.isArray(corrections) ? corrections : []) {
    const id = String(item?.id || item?.claim || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const source = String(item.source || '')
    const rawStatus = String(item.status || '').trim()
    const explicitVerified = item.verified === true
      || String(item.verification || '').toLowerCase() === 'verified'
      || rawStatus === 'verified' || rawStatus === '已核实'
    const provisionalSource = !explicitVerified && /(analysis|report|relay|hearsay|转述|分析|报告)/i.test(source)
    const requiresCheck = item.requiresCheck === true || provisionalSource
      || ['requires-check', 'pending', 'unverified', '待核'].includes(rawStatus.toLowerCase())
    const status = requiresCheck ? 'requires-check' : (rawStatus || 'corrected')
    const verification = String(item.verification || (explicitVerified ? 'verified' : requiresCheck ? 'requires-check' : ''))
    out.push({
      id,
      claim: String(item.claim || ''),
      original: String(item.original || ''),
      corrected: String(item.corrected || ''),
      reason: String(item.reason || ''),
      source,
      status,
      evidence: String(item.evidence || ''),
      originalLocation: String(item.originalLocation || item.location || item.line || ''),
      version: String(item.version || item.originalVersion || ''),
      originalValue: item.originalValue !== undefined && item.originalValue !== null
        ? String(item.originalValue) : String(item.original || ''),
      correctedValue: item.correctedValue !== undefined && item.correctedValue !== null
        ? String(item.correctedValue) : String(item.corrected || ''),
      unverifiedChannels: listOf(item.unverifiedChannels || item.unverified || item.notCheckedChannels),
      searchedSources: listOf(item.searchedSources || item.searched || item.checkedSources),
      verification,
      requiresCheck,
      createdAt: iso(item.createdAt || new Date()),
    })
  }
  return out
}

const REPORT_COUNT_META = {
  units: { label: '单位数', unit: '个' },
  instances: { label: '实例数', unit: '个' },
  attachments: { label: '附件份数', unit: '份' },
  distinctFindings: { label: '独立发现数', unit: '条' },
  evidenceFiles: { label: '证据文件数', unit: '份' },
  rawRecords: { label: '原始记录数', unit: '条' },
  operations: { label: '操作次数', unit: '次' },
  mergedIssues: { label: '归并问题数', unit: '个' },
  reviewedConclusions: { label: '独立审核结论数', unit: '条' },
  sameNameUnits: { label: '同名单位数', unit: '组' },
}

function normalizeReportCounts(input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const keys = [...new Set([
    ...Object.keys(REPORT_COUNT_META),
    ...Object.keys(source).filter(key => !key.endsWith('Unit') && !key.endsWith('Label')),
  ])]
  const out = {}
  for (const key of keys) {
    const meta = REPORT_COUNT_META[key] || {
      label: String(source[`${key}Label`] || key),
      unit: String(source[`${key}Unit`] || '项'),
    }
    const raw = source[key]
    const value = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 ? raw : null
    out[key] = {
      value,
      unit: meta.unit,
      label: meta.label,
      source: value === null ? 'unknown' : 'report-self-reported',
      verified: false,
      note: value === null ? '未提供有效数字，保持未知。' : '报告自述，未独立核实。',
    }
  }
  return out
}

const hasSnapshotValue = value => value !== undefined && value !== null && value !== ''

function normalizeSnapshotWindow(context = {}) {
  const startGiven = hasSnapshotValue(context.windowStart)
  const endGiven = hasSnapshotValue(context.windowEnd)
  const startMs = startGiven ? parseTime(context.windowStart) : null
  const endMs = endGiven ? parseTime(context.windowEnd) : null
  const issues = []
  const notices = []
  if (!startGiven && !endGiven) {
    return {
      provided: false,
      startAt: null, endAt: null,
      startBeijing: null, endBeijing: null,
      comparable: null, issues, notices, timezoneNormalized: false,
    }
  }
  let comparable = true
  if (!startGiven || !endGiven) {
    issues.push('incomplete-window')
    comparable = false
  } else if (startMs === null || endMs === null) {
    issues.push('invalid-window')
    comparable = false
  } else if (startMs === endMs) {
    issues.push('equal-window-endpoints')
    comparable = false
  } else if (startMs > endMs) {
    issues.push('reversed-window')
    comparable = false
  }
  if (startGiven && endGiven && (String(context.windowStart).includes('T') || String(context.windowEnd).includes('T'))) {
    notices.push('timezone-normalized-to-utc-and-beijing')
  }
  const previousGiven = hasSnapshotValue(context.previousWindowStart) || hasSnapshotValue(context.previousWindowEnd)
  let previousWindowStartAt = null
  let previousWindowEndAt = null
  if (previousGiven) {
    const previousStart = hasSnapshotValue(context.previousWindowStart) ? parseTime(context.previousWindowStart) : null
    const previousEnd = hasSnapshotValue(context.previousWindowEnd) ? parseTime(context.previousWindowEnd) : null
    previousWindowStartAt = iso(previousStart)
    previousWindowEndAt = iso(previousEnd)
    if (previousStart === null || previousEnd === null) {
      issues.push('invalid-previous-window')
      comparable = false
    } else if (startMs === null || endMs === null || previousStart !== startMs || previousEnd !== endMs) {
      issues.push('different-time-window')
      comparable = false
    }
  }
  return {
    provided: true,
    startAt: iso(startMs),
    endAt: iso(endMs),
    startBeijing: startMs === null ? null : beijing(startMs),
    endBeijing: endMs === null ? null : beijing(endMs),
    previousWindowStartAt,
    previousWindowEndAt,
    comparable,
    issues,
    notices,
    timezoneNormalized: notices.includes('timezone-normalized-to-utc-and-beijing'),
  }
}

function normalizeSnapshotRetention(context = {}) {
  const raw = context.retention && typeof context.retention === 'object' && !Array.isArray(context.retention)
    ? context.retention : {}
  const flag = name => context[name] === true || raw[name] === true
  const expired = flag('retentionExpired') || raw.expired === true
  const truncated = flag('truncated')
  const rotated = flag('rotated')
  const compressed = flag('compressed')
  const missingIndex = flag('missingIndex')
  const issues = []
  if (expired) issues.push('retention-expired')
  if (truncated) issues.push('snapshot-truncated')
  if (missingIndex) issues.push('missing-snapshot-index')
  return { expired, truncated, rotated, compressed, missingIndex, issues }
}

function evaluateClaims(claims = [], transcript = null, options = {}) {
  const auditSessionId = String(options.sessionId || '')
  const context = options.context && typeof options.context === 'object' ? options.context : {}
  const asOfMs = parseTime(context.asOf || context.snapshot?.cutoff) ?? transcript?.endTime ?? Date.now()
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
    const matchedCalls = transcript && evidenceIds.length
      ? transcript.calls.filter(call => evidenceIds.includes(call.id))
      : []
    const evidenceTimes = matchedCalls.map(call => parseTime(call.time)).filter(value => value !== null)
    const explicitEvidenceAt = parseTime(claim.evidenceAt || claim.evidenceGeneratedAt || claim.evidenceTime)
    const evidenceAtMs = explicitEvidenceAt ?? (evidenceTimes.length ? Math.max(...evidenceTimes) : null)
    const generatedAtMs = parseTime(claim.generatedAt || claim.reportGeneratedAt)
    const expiresAtMs = parseTime(claim.expiresAt || claim.evidenceExpiresAt)
    const adopted = claim.adopted === false ? false : true
    const otherSession = Boolean(auditSessionId && claim.sessionId && String(claim.sessionId) !== auditSessionId)
    const documentMentionOnly = claim.sourceKind === 'document-mention'
      || claim.kind === 'document-mention' || claim.mentionOnly === true
    const evidenceAfterReport = generatedAtMs !== null && evidenceAtMs !== null && evidenceAtMs > generatedAtMs
    const expired = expiresAtMs !== null && asOfMs !== null && asOfMs > expiresAtMs
    const reasons = []
    if (assistantMentions === 0) reasons.push('no-assistant-mention')
    if (evidenceMatched === 0) reasons.push('no-matching-evidence')
    if (adopted === false) reasons.push('not-adopted')
    if (otherSession) reasons.push('other-session')
    if (documentMentionOnly) reasons.push('document-mention-only')
    if (evidenceAfterReport) reasons.push('evidence-after-report')
    if (expired) reasons.push('evidence-expired')
    const contributed = reasons.length === 0
    let conclusion = contributed
      ? '存在已核实的对应调用与产物引用，可归因于本次贡献。'
      : '所核主会话未见对应显式调用，预置能力贡献未证实。'
    if (!contributed && documentMentionOnly) conclusion = '仅见文档提及，未见本次贡献的对应显式调用与证据。'
    else if (!contributed && otherSession) conclusion = '对应记录属于其他会话，不能归因于本次贡献。'
    else if (!contributed && adopted === false) conclusion = '结果未被采用，不能写成已贡献。'
    else if (!contributed && evidenceAfterReport) conclusion = '证据形成时间晚于报告生成时间，不能写成已贡献。'
    else if (!contributed && expired) conclusion = '证据已过期，不能写成已贡献。'
    return {
      id,
      claim: String(claim.text || ''),
      capability: String(claim.capability || ''),
      author: String(claim.author || claim.reportAuthor || 'unknown'),
      generatedAt: iso(generatedAtMs),
      reviewedBy: String(claim.reviewedBy || claim.reviewer || claim.auditor || ''),
      reviewedAt: iso(parseTime(claim.reviewedAt || claim.reviewerAt)),
      adopted,
      evidenceAt: iso(evidenceAtMs),
      evidenceAfterReport,
      expiresAt: iso(expiresAtMs),
      expired,
      otherSession,
      documentMentionOnly,
      reasons,
      assistantMentions,
      toolMatches,
      evidenceMatched,
      contributed,
      status: contributed ? 'contributed' : 'unproven',
      conclusion,
    }
  })
}

export function buildTraceAudit({ rows = [], transcript = null, sessionId = '', context = {} } = {}) {
  const scopedRows = sessionId ? rows.filter(row => String(row.session_id || '') === String(sessionId)) : rows
  const classified = scopedRows.map(classifyTraceRow)
  const callRows = classified.filter(row => row.recordType === 'call')
  const messageRows = classified.filter(row => row.recordType === 'message')
  const otherRows = classified.filter(row => row.recordType === 'other')
  const sessionIds = new Set(scopedRows.map(row => String(row.session_id || '')).filter(Boolean))
  const scopeAmbiguous = Boolean(transcript && !sessionId && sessionIds.size > 1)
  const callIdentityOf = row => String(row.session_id || '') + '|' + String(row.callKey || '')
  const callByIdentity = new Map()
  for (const row of callRows) callByIdentity.set(callIdentityOf(row), row)
  const uniqueCallRows = [...callByIdentity.values()]
  const uniqueCalls = uniqueCallRows.length
  const terminalCalls = uniqueCallRows.filter(row => row.outcome !== 'running').length
  const runningCalls = uniqueCallRows.filter(row => row.outcome === 'running').length
  const callOutcomes = { ok: 0, blocked: 0, error: 0, interrupted: 0, running: 0 }
  for (const row of uniqueCallRows) if (Object.prototype.hasOwnProperty.call(callOutcomes, row.outcome)) callOutcomes[row.outcome] += 1
  const successRate = terminalCalls > 0 ? Math.round((callOutcomes.ok / terminalCalls) * 1000) / 10 : null
  const messageOrigins = { auto: 0, client: 0, confirmedHuman: 0, unknown: 0 }
  for (const row of messageRows) {
    if (row.sourceKind === 'confirmed-human') messageOrigins.confirmedHuman += 1
    else if (row.sourceKind === 'client') messageOrigins.client += 1
    else if (row.sourceKind === 'auto') messageOrigins.auto += 1
    else messageOrigins.unknown += 1
  }
  const traceCallIds = new Set(uniqueCallRows.map(row => row.callKey))
  const transcriptCallIds = new Set(transcript?.callIds || [])
  const traceOnly = transcript ? [...traceCallIds].filter(id => !transcriptCallIds.has(id)) : []
  const sessionOnly = transcript ? [...transcriptCallIds].filter(id => !traceCallIds.has(id)) : []
  const transcriptCallMap = new Map((transcript?.calls || []).map(call => [call.id, call]))
  const toolNameMismatch = transcript
    ? uniqueCallRows.filter(row => transcriptCallMap.has(row.callKey) && transcriptCallMap.get(row.callKey).name !== String(row.tool || '')).length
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
    conflicts: transcript.resultConflicts || [],
    conflictCount: transcript.resultConflictCount ?? (transcript.resultConflicts || []).length,
    missingForCalls: noResult,
    orphanForCalls: orphanResults,
    traceOnly,
    sessionOnly,
    toolNameMismatch,
    scopeAmbiguous,
    comparable: !scopeAmbiguous,
    scopeNote: scopeAmbiguous
      ? '未指定会话且过程库含多个会话；双源比对仅作汇总提示，不能当作单会话对账。'
      : '',
    completeness: transcript.decodeErrors + transcript.parseErrors + transcript.sequenceBreaks > 0 ? 'partial' : 'complete',
  } : {
    available: false,
    scopeAmbiguous: Boolean(!sessionId && sessionIds.size > 1),
    completeness: 'unknown',
    reason: '未提供会话原始事件档案；只能核对过程库单源。',
  }
  const callTimes = transcript?.calls?.length
    ? transcript.calls.map(call => ({ id: call.id, name: call.name, time: call.time, instanceId: call.instanceId || '' }))
    : uniqueCallRows.map(row => ({ id: row.callKey, name: String(row.tool || ''), time: parseTime(row.created_at), instanceId: '' }))
  const versions = versionSegments(callTimes, context.versionObservations || [])
  const claims = evaluateClaims(context.claims || [], transcript, { sessionId, context })
  const categories = categoryCounts(uniqueCallRows, context.categoryMapping)
  const reportCounts = normalizeReportCounts(context.reportCounts || {})
  const snapshotContext = context.snapshot && typeof context.snapshot === 'object' ? context.snapshot : {}
  const windowInfo = normalizeSnapshotWindow(snapshotContext)
  const retentionInfo = normalizeSnapshotRetention(snapshotContext)
  const snapshotIssues = [...new Set([...windowInfo.issues, ...retentionInfo.issues])]
  const oldPrefixBytes = hasSnapshotValue(snapshotContext.oldPrefixBytes)
    && Number.isFinite(Number(snapshotContext.oldPrefixBytes)) && Number(snapshotContext.oldPrefixBytes) >= 0
    ? Math.floor(Number(snapshotContext.oldPrefixBytes)) : null
  const oldPrefixSha256 = String(snapshotContext.oldPrefixSha256 || '')
  if (oldPrefixSha256 && oldPrefixBytes === null) snapshotIssues.push('missing-prefix-bytes')
  const snapshot = transcript ? {
    path: transcript.path,
    bytes: transcript.bytes,
    sha256: transcript.sha256,
    sourceTotalBytes: transcript.sourceTotalBytes,
    prefixBytes: transcript.prefixBytes,
    prefixMode: transcript.prefixMode,
    frames: transcript.frames,
    lines: transcript.lines,
    events: transcript.events,
    turns: transcript.turns,
    startAt: transcript.startAt,
    endAt: transcript.endAt,
    startBeijing: transcript.startBeijing,
    endBeijing: transcript.endBeijing,
    cutoff: snapshotContext.cutoff || transcript.endBeijing,
    timezone: 'Asia/Shanghai',
    utcOffset: '+08:00',
    oldPrefixBytes,
    oldPrefixSha256,
    oldPrefixMatches: null,
    appendedBytes: oldPrefixBytes !== null && transcript.bytes >= oldPrefixBytes ? transcript.bytes - oldPrefixBytes : null,
    appendedEvents: null,
    appendedCalls: null,
    appendedTurns: null,
    window: windowInfo,
    retention: retentionInfo,
    issues: snapshotIssues,
  } : null
  if (snapshot && snapshot.oldPrefixBytes !== null) {
    const prefix = readFilePrefix(transcript.path, snapshot.oldPrefixBytes)
    if (prefix.length < snapshot.oldPrefixBytes) {
      snapshotIssues.push('prefix-exceeds-file')
    } else {
      snapshot.oldPrefixMatches = snapshot.oldPrefixSha256 ? sha(prefix) === snapshot.oldPrefixSha256 : null
    }
    if (hasSnapshotValue(snapshotContext.oldEventCount) && Number.isFinite(Number(snapshotContext.oldEventCount))) snapshot.appendedEvents = transcript.events - Number(snapshotContext.oldEventCount)
    if (hasSnapshotValue(snapshotContext.oldCallCount) && Number.isFinite(Number(snapshotContext.oldCallCount))) snapshot.appendedCalls = transcript.callEvents - Number(snapshotContext.oldCallCount)
    if (hasSnapshotValue(snapshotContext.oldTurnCount) && Number.isFinite(Number(snapshotContext.oldTurnCount))) snapshot.appendedTurns = transcript.turns - Number(snapshotContext.oldTurnCount)
  }
  if (transcript && (transcript.decodeErrors + transcript.parseErrors + transcript.sequenceBreaks > 0)) snapshotIssues.push('transcript-partial')
  if (snapshot) snapshot.issues = [...new Set(snapshotIssues)]
  const corrections = normalizeCorrections(context.corrections || [])
  const transcriptPartial = Boolean(transcript && (transcript.decodeErrors + transcript.parseErrors + transcript.sequenceBreaks > 0))
  const completeness = transcript
    ? (transcriptPartial || snapshotIssues.length > 0 ? 'partial' : 'complete')
    : 'trace-only'
  const units = {
    rawRows: { value: scopedRows.length, unit: '行', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    uniqueCalls: { value: uniqueCalls, unit: '次唯一调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    terminalCalls: { value: terminalCalls, unit: '次已终结调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    runningCalls: { value: runningCalls, unit: '次运行中调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    messageMarkers: { value: messageRows.length, unit: '条消息标记', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    evidenceFiles: { value: transcript ? 1 : 0, unit: '份会话档案', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    operations: { value: uniqueCalls, unit: '次工具调用', scope: sessionId || '全部会话', cutoff: snapshot?.cutoff || null, completeness },
    mergedIssues: {
      value: reportCounts.mergedIssues?.value ?? null, unit: '个归并问题', scope: sessionId || '全部会话',
      cutoff: snapshot?.cutoff || null, completeness,
      note: reportCounts.mergedIssues?.value === null || reportCounts.mergedIssues?.value === undefined
        ? '未提供归并问题清单，保持未知。' : reportCounts.mergedIssues.note,
    },
    reviewedConclusions: {
      value: reportCounts.reviewedConclusions?.value ?? null, unit: '条独立审核结论', scope: sessionId || '全部会话',
      cutoff: snapshot?.cutoff || null, completeness,
      note: reportCounts.reviewedConclusions?.value === null || reportCounts.reviewedConclusions?.value === undefined
        ? '未提供独立审核结论，保持未评估。' : reportCounts.reviewedConclusions.note,
    },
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
      reportCounts,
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
      '- 结果冲突：' + (s.results.conflictCount ?? 0),
      '- 多次结果的调用：' + s.results.callsWithMultipleResults.length,
      '- 缺结果调用：' + s.results.missingForCalls,
      '- 孤立结果：' + s.results.orphanForCalls,
      '- 过程库独有调用：' + s.results.traceOnly.length,
      '- 原始事件独有调用：' + s.results.sessionOnly.length,
      '- 工具名差异：' + s.results.toolNameMismatch,
      '- 核对完整性：' + s.results.completeness,
    )
    if (s.results.scopeAmbiguous) lines.push('- 范围提示：' + (s.results.scopeNote || '未指定会话，禁止当作单会话对账。'))
  } else lines.push('- ' + s.results.reason)
  lines.push('', '## A04 版本区段', '', '- 依据：' + s.versions.basis, '- 整场单一构建：' + (s.versions.singleBuild === null ? 'null（未证实）' : s.versions.singleBuild), '- 说明：' + s.versions.note, '')
  for (const segment of s.versions.segments) {
    const extras = []
    if (segment.instanceId) extras.push('实例 ' + segment.instanceId)
    if (segment.hostVersion) extras.push('宿主 ' + segment.hostVersion)
    if (segment.pluginVersion) extras.push('插件 ' + segment.pluginVersion)
    if (segment.clientSha256) extras.push('客户端 ' + String(segment.clientSha256).slice(0, 12))
    if (segment.observedAt) extras.push('观察 ' + segment.observedAt)
    lines.push('- ' + (segment.version || '未知版本') + ' / ' + (segment.buildId || '未知构建') + '：' + segment.calls + ' 次调用' +
      (segment.firstBeijing ? '（' + segment.firstBeijing + ' 至 ' + segment.lastBeijing + '）' : '') +
      (extras.length ? '；' + extras.join('；') : ''))
  }
  if (s.versions.unknownCalls) lines.push('- 无法归属：' + s.versions.unknownCalls + ' 次')
  lines.push('- 并行实例歧义：' + (s.versions.ambiguousCalls || 0) + ' 次')
  lines.push('- 缺少安装时间的忽略观察：' + (s.versions.ignoredObservations || 0) + ' 条')
  lines.push('', '## A05 能力归因', '')
  if (!s.claims.length) lines.push('- 未提供待核主张。')
  for (const claim of s.claims) {
    const meta = []
    if (claim.author && claim.author !== 'unknown') meta.push('作者 ' + claim.author)
    if (claim.generatedAt) meta.push('生成 ' + claim.generatedAt)
    if (claim.reviewedBy) meta.push('审核 ' + claim.reviewedBy)
    if (claim.adopted === false) meta.push('未采用')
    if (claim.evidenceAt) meta.push('证据时间 ' + claim.evidenceAt)
    if (claim.evidenceAfterReport) meta.push('证据晚于报告生成')
    if (claim.expired) meta.push('证据已过期')
    if (claim.otherSession) meta.push('其他会话')
    if (claim.documentMentionOnly) meta.push('仅文档提及')
    lines.push('- ' + claim.claim + '：' + claim.conclusion + '（助手提及 ' + claim.assistantMentions + ' 条，工具命中 ' + claim.toolMatches + ' 次，证据引用命中 ' + claim.evidenceMatched + ' 个' +
      (meta.length ? '；' + meta.join('；') : '') + '）')
  }
  lines.push('', '## A06 单位与类别', '')
  for (const [key, item] of Object.entries(audit.units)) {
    lines.push('- ' + key + '：' + (item.value === null ? '未知' : item.value) + ' ' + item.unit + (item.note ? '（' + item.note + '）' : ''))
  }
  lines.push('- 已列类别合计：' + s.categories.listedTotal + '；其他类别：' + s.categories.otherTotal + '；总数：' + s.categories.total)
  for (const row of s.categories.rows) lines.push('  - ' + row.name + '：' + row.count)
  lines.push('- 报告自述数字（不同单位不得合并计算，未独立核实）：')
  for (const item of Object.values(s.reportCounts || {})) {
    lines.push('  - ' + item.label + '：' + (item.value === null ? '未知' : item.value + ' ' + item.unit) + '（' + item.note + '）')
  }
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
      '- 新增字节：' + (s.snapshot.appendedBytes === null ? '未知' : s.snapshot.appendedBytes),
      '- 新增事件：' + (s.snapshot.appendedEvents === null ? '未知' : s.snapshot.appendedEvents),
      '- 新增调用：' + (s.snapshot.appendedCalls === null ? '未知' : s.snapshot.appendedCalls),
      '- 新增轮次：' + (s.snapshot.appendedTurns === null ? '未知' : s.snapshot.appendedTurns),
      '- 统计窗口（UTC）：' + (s.snapshot.window?.startAt || '未提供') + ' 至 ' + (s.snapshot.window?.endAt || '未提供'),
      '- 统计窗口（北京时间）：' + (s.snapshot.window?.startBeijing || '未提供') + ' 至 ' + (s.snapshot.window?.endBeijing || '未提供'),
      '- 窗口可比较：' + (s.snapshot.window?.comparable === null ? '不适用' : s.snapshot.window?.comparable ? '是' : '否'),
      '- 窗口问题：' + ((s.snapshot.window?.issues || []).length ? s.snapshot.window.issues.join('、') : '无'),
      '- 窗口提示：' + ((s.snapshot.window?.notices || []).length ? s.snapshot.window.notices.join('、') : '无'),
      '- 保留/轮转：expired=' + Boolean(s.snapshot.retention?.expired) + ' truncated=' + Boolean(s.snapshot.retention?.truncated) +
        ' rotated=' + Boolean(s.snapshot.retention?.rotated) + ' compressed=' + Boolean(s.snapshot.retention?.compressed) +
        ' missingIndex=' + Boolean(s.snapshot.retention?.missingIndex),
      '- 快照问题：' + ((s.snapshot.issues || []).length ? s.snapshot.issues.join('、') : '无'),
    )
  } else lines.push('- 未提供会话原始事件档案。')
  lines.push('', '## A09 更正记录', '')
  if (!s.corrections.length) lines.push('- 暂无更正记录。')
  for (const correction of s.corrections) {
    const extras = []
    if (correction.originalLocation) extras.push('出处 ' + correction.originalLocation)
    if (correction.version) extras.push('版本 ' + correction.version)
    if (correction.requiresCheck) extras.push('状态 待核')
    if (correction.searchedSources?.length) extras.push('已查 ' + correction.searchedSources.join('、'))
    if (correction.unverifiedChannels?.length) extras.push('未核 ' + correction.unverifiedChannels.join('、'))
    if (correction.verification) extras.push('核验 ' + correction.verification)
    lines.push('- ' + correction.claim + '：' + correction.original + ' → ' + correction.corrected +
      '；原因：' + correction.reason + '；来源：' + correction.source + (extras.length ? '；' + extras.join('；') : ''))
  }
  lines.push('', '## A10 证据边界', '', '- 本报告由只读过程库与原始会话档案生成；不修改原始记录。', '- 缺少原始事件、版本观察或独立审核时，对应字段保持未知或 null。')
  return lines.join('\n')
}

export function auditTraceSession({ dbPath, transcriptPath = '', sessionId = '', context = {} } = {}) {
  const rows = readTraceRows(dbPath, sessionId)
  const requestedPrefix = Number(context?.snapshot?.prefixBytes)
  const maxBytes = Number.isSafeInteger(requestedPrefix) && requestedPrefix > 0 ? requestedPrefix : null
  const transcript = transcriptPath ? readTranscriptSummary(transcriptPath, { claims: context.claims || [], maxBytes }) : null
  const storedCorrections = readTraceCorrections(dbPath, sessionId)
  const mergedContext = {
    ...context,
    corrections: [...storedCorrections, ...(Array.isArray(context.corrections) ? context.corrections : [])],
  }
  return buildTraceAudit({ rows, transcript, sessionId, context: mergedContext })
}
