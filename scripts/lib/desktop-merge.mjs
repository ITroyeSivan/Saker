// Compare a restored (older) Saker database with the pre-restore safety
// snapshot and merge additive rows by stable primary keys. Existing rows are
// never overwritten: differences are reported as conflicts for manual review.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const MERGE_TABLES = [
  { name: 'findings', key: ['session_id', 'id'] },
  { name: 'saker_finding_meta', key: ['session_id', 'finding_id'] },
  { name: 'saker_finding_names', key: ['session_id', 'finding_id', 'name_seq'] },
  { name: 'saker_finding_formal_reviews', key: ['session_id', 'finding_id', 'review_seq'] },
  { name: 'saker_finding_notes', key: ['session_id', 'round_id', 'finding_id'] },
  { name: 'saker_finding_access', key: ['session_id', 'finding_id'] },
  { name: 'task_rounds', key: ['session_id', 'started_at'] },
  { name: 'task_policy', key: ['session_id'] },
  { name: 'saker_round_scopes', key: ['root_id', 'started_at'] },
  { name: 'business_materials', key: ['session_id', 'id'] },
]

const CONFLICT_STATE_SCHEMA = 'saker.desktop-merge-conflicts/1'
const CONFLICT_FILE = 'merge-conflicts.json'
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const canonical = (row, columns) => JSON.stringify(columns.map(column => row[column] ?? null))
const quote = name => '"' + String(name).replaceAll('"', '""') + '"'
const conflictStatePath = livePath => join(dirname(livePath), CONFLICT_FILE)
const conflictKey = item => `${item.table}\0${(item.key || []).map(String).join('\0')}`

function columnsOf(db, table) {
  const tableExists = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type='table' AND name=?").get(table)
  if (!tableExists) return []
  return db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(row => String(row.name))
}

function rowMap(db, table, key, columns) {
  const map = new Map()
  if (!columns.length) return map
  const rows = db.prepare(`SELECT ${columns.map(quote).join(',')} FROM ${quote(table)} ORDER BY ${key.map(quote).join(',')}`).all()
  for (const row of rows) map.set(key.map(column => String(row[column] ?? '')).join('\0'), row)
  return map
}

function readConflictState(path) {
  if (!existsSync(path)) return { exists: false, state: null, error: '' }
  try {
    const state = JSON.parse(readFileSync(path, 'utf8'))
    if (!state || typeof state !== 'object' || !Array.isArray(state.unresolved)) {
      return { exists: true, state: null, error: '冲突状态缺少 unresolved 数组' }
    }
    return { exists: true, state, error: '' }
  } catch (error) {
    return { exists: true, state: null, error: String(error?.message || error) }
  }
}

function writeConflictState(path, state) {
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n', 'utf8')
}

function counterState(db) {
  const counterColumns = columnsOf(db, 'counters')
  const findingColumns = columnsOf(db, 'findings')
  if (!counterColumns.includes('session_id') || !counterColumns.includes('mode') || !counterColumns.includes('last_seq')
    || !findingColumns.includes('session_id') || !findingColumns.includes('mode') || !findingColumns.includes('seq')) return null
  const state = new Map()
  for (const row of db.prepare('SELECT session_id,mode,last_seq FROM counters').all()) {
    const key = String(row.session_id) + '\0' + String(row.mode)
    state.set(key, Number(row.last_seq) || 0)
  }
  for (const row of db.prepare('SELECT session_id,mode,MAX(seq) AS max_seq FROM findings GROUP BY session_id,mode').all()) {
    const key = String(row.session_id) + '\0' + String(row.mode)
    state.set(key, Math.max(state.get(key) || 0, Number(row.max_seq) || 0))
  }
  return state
}

function planCounterSync(live, candidate) {
  const liveCounters = counterState(live)
  const candidateCounters = counterState(candidate)
  if (!liveCounters || !candidateCounters) return []
  const plan = []
  for (const [key, desired] of candidateCounters) {
    if (desired > (liveCounters.get(key) || 0)) {
      const [sessionId, mode] = key.split('\0')
      plan.push({ session_id: sessionId, mode, last_seq: desired })
    }
  }
  return plan.slice().sort((a, b) => a.session_id.localeCompare(b.session_id) || a.mode.localeCompare(b.mode))
}

function applyCounterPlan(live, plan) {
  const statement = live.prepare(`INSERT INTO counters(session_id,mode,last_seq) VALUES(?,?,?)
    ON CONFLICT(session_id,mode) DO UPDATE SET last_seq =
      CASE WHEN excluded.last_seq > counters.last_seq THEN excluded.last_seq ELSE counters.last_seq END`)
  for (const row of plan) statement.run(row.session_id, row.mode, row.last_seq)
  live.exec(`INSERT INTO counters(session_id,mode,last_seq)
    SELECT session_id,mode,MAX(seq) FROM findings GROUP BY session_id,mode
    ON CONFLICT(session_id,mode) DO UPDATE SET last_seq =
      CASE WHEN excluded.last_seq > counters.last_seq THEN excluded.last_seq ELSE counters.last_seq END`)
}

function normalizeResolution(value) {
  const resolution = String(value || 'keep-base').trim().toLowerCase()
  if (['keep-base', 'base', 'keep-local', 'local'].includes(resolution)) return 'keep-base'
  if (['accept-candidate', 'candidate', 'keep-candidate'].includes(resolution)) return 'accept-candidate'
  throw new Error('resolution 只能是 keep-base 或 accept-candidate')
}

function normalizeConflictKey(value) {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.startsWith('[')) {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parsed.map(String)
    }
    return trimmed.split('\0').map(String)
  }
  return []
}

export function inspectDesktopMerge({ home, safety, apply = false, now = Date.now() } = {}) {
  const root = resolve(String(home || ''))
  const snapshot = resolve(String(safety || ''))
  const livePath = join(root, 'redteam-results', 'results.db')
  const candidatePath = join(snapshot, 'data', 'redteam-results', 'results.db')
  const statePath = conflictStatePath(livePath)
  const base = {
    schema: 'saker.desktop-merge/1',
    home: root, safety: snapshot, apply: apply === true, writes: 0,
    countersSynchronized: 0, inserted: [], conflicts: [], blocked: false, reasons: [], tables: [],
    conflictStatePath: statePath,
  }
  if (!existsSync(livePath) || !existsSync(candidatePath))
    return { ...base, status: 'not-applicable', reasons: ['缺少恢复后数据库或回退前安全快照数据库'] }

  const previousState = readConflictState(statePath)
  const unresolved = previousState.state?.unresolved || []
  if (apply) {
    if (previousState.exists && previousState.error)
      return { ...base, status: 'blocked', blocked: true, reasons: [`冲突状态文件损坏：${previousState.error}`] }
    if (unresolved.length) {
      return {
        ...base, status: 'blocked', blocked: true,
        reasons: [`存在 ${unresolved.length} 项未人工确认的冲突，必须先确认后才能继续合并`],
        unresolvedConflictCount: unresolved.length,
      }
    }
  }

  const resolvedHistory = Array.isArray(previousState.state?.resolved) ? previousState.state.resolved : []
  const resolvedCandidates = new Map()
  for (const item of resolvedHistory) {
    const key = conflictKey(item)
    if (!resolvedCandidates.has(key)) resolvedCandidates.set(key, new Set())
    resolvedCandidates.get(key).add(String(item.candidateSha256 || ''))
  }

  let live, candidate
  try {
    live = new DatabaseSync(livePath, { readOnly: apply !== true })
    candidate = new DatabaseSync(candidatePath, { readOnly: true })
    const plan = []
    let acknowledgedConflicts = 0
    for (const spec of MERGE_TABLES) {
      const liveColumns = columnsOf(live, spec.name)
      const candidateColumns = columnsOf(candidate, spec.name)
      if (!liveColumns.length && !candidateColumns.length) continue
      if (!liveColumns.length && candidateColumns.length) {
        base.blocked = true
        base.reasons.push(`恢复后的数据库缺少表 ${spec.name}，不能无损合并`)
        continue
      }
      if (!candidateColumns.length) { base.tables.push({ table: spec.name, candidates: 0, inserts: 0, conflicts: 0, skipped: 0 }); continue }
      if (!spec.key.every(column => liveColumns.includes(column) && candidateColumns.includes(column))) {
        base.blocked = true
        base.reasons.push(`表 ${spec.name} 缺少稳定主键列 ${spec.key.join(',')}`)
        continue
      }
      const newColumns = candidateColumns.filter(column => !liveColumns.includes(column))
      if (newColumns.length) {
        base.blocked = true
        base.reasons.push(`回退前快照表 ${spec.name} 含旧库不认识的列：${newColumns.join(',')}`)
        continue
      }
      const common = candidateColumns.filter(column => liveColumns.includes(column))
      const liveRows = rowMap(live, spec.name, spec.key, common)
      const candidateRows = rowMap(candidate, spec.name, spec.key, common)
      let inserts = 0, conflicts = 0, skipped = 0
      for (const [key, row] of candidateRows) {
        const existing = liveRows.get(key)
        if (!existing) {
          plan.push({ table: spec.name, columns: common, row, key })
          inserts += 1
        } else {
          const baseSha256 = sha(canonical(existing, common))
          const candidateSha256 = sha(canonical(row, common))
          if (baseSha256 === candidateSha256) { skipped += 1; continue }
          const resolvedForRow = resolvedCandidates.get(`${spec.name}\0${key}`)
          if (resolvedForRow?.has(candidateSha256)) {
            acknowledgedConflicts += 1
            skipped += 1
            continue
          }
          conflicts += 1
          base.conflicts.push({
            table: spec.name, key: key.split('\0'), keyColumns: spec.key, columns: common,
            baseSha256, candidateSha256, resolution: 'manual-required',
          })
        }
      }
      base.tables.push({ table: spec.name, candidates: candidateRows.size, inserts, conflicts, skipped })
    }
    if (acknowledgedConflicts) base.acknowledgedConflicts = acknowledgedConflicts
    const counterPlan = planCounterSync(live, candidate)
    base.countersSynchronized = counterPlan.length
    base.counterUpdates = counterPlan.map(row => ({ session_id: row.session_id, mode: row.mode, last_seq: row.last_seq }))
    if (base.blocked || !apply) {
      return {
        ...base,
        status: base.blocked ? 'blocked' : (base.conflicts.length ? 'plan-with-conflicts' : 'plan'),
        plannedInserts: plan.length,
      }
    }

    let safetyCopy = ''
    if (plan.length || counterPlan.length || base.conflicts.length) {
      safetyCopy = join(snapshot, `merge-preapply-${new Date(now).toISOString().replace(/[:.]/g, '-')}.db`)
      if (!existsSync(safetyCopy)) live.exec(`VACUUM INTO ${quote(safetyCopy).replaceAll('"', "'")}`)
    }
    if (plan.length || counterPlan.length) {
      live.exec('BEGIN IMMEDIATE')
      try {
        for (const entry of plan) {
          const marks = entry.columns.map(() => '?').join(',')
          live.prepare(`INSERT INTO ${quote(entry.table)} (${entry.columns.map(quote).join(',')}) VALUES (${marks})`)
            .run(...entry.columns.map(column => entry.row[column] ?? null))
          base.inserted.push({ table: entry.table, key: entry.key.split('\0') })
          base.writes += 1
        }
        applyCounterPlan(live, counterPlan)
        live.exec('COMMIT')
      } catch (error) {
        try { live.exec('ROLLBACK') } catch { /* already rolled back */ }
        base.blocked = true
        base.reasons.push('合并写入失败，已回滚：' + String(error?.message || error))
        base.writes = 0
        base.inserted = []
        base.countersSynchronized = 0
        base.counterUpdates = []
      }
    }
    base.status = base.blocked ? 'blocked'
      : base.conflicts.length ? 'merged-with-conflicts'
        : (base.writes || base.countersSynchronized ? 'merged' : 'noop')

    if (base.conflicts.length && !base.blocked) {
      const nowIso = new Date(now).toISOString()
      const state = {
        schema: CONFLICT_STATE_SCHEMA,
        home: root,
        safety: snapshot,
        liveDatabase: livePath,
        candidateDatabase: candidatePath,
        baseSnapshot: safetyCopy || previousState.state?.baseSnapshot || null,
        createdAt: previousState.state?.createdAt || nowIso,
        updatedAt: nowIso,
        unresolved: base.conflicts.map(item => ({
          ...item,
          snapshot,
          baseSnapshot: safetyCopy || previousState.state?.baseSnapshot || null,
        })),
        resolved: resolvedHistory,
      }
      writeConflictState(statePath, state)
      base.unresolvedConflictCount = state.unresolved.length
      base.baseSnapshot = state.baseSnapshot
    }
    base.reportFile = join(snapshot, 'merge-report.json')
    writeFileSync(base.reportFile, JSON.stringify(base, null, 2) + '\n', 'utf8')
    return base
  } finally {
    try { live?.close() } catch { /* ignore */ }
    try { candidate?.close() } catch { /* ignore */ }
  }
}

export function confirmDesktopMergeConflict({
  home,
  safety,
  table,
  key,
  resolution = 'keep-base',
  actor = 'desktop-user',
  note = '',
  now = Date.now(),
} = {}) {
  const root = resolve(String(home || ''))
  const snapshot = resolve(String(safety || ''))
  const livePath = join(root, 'redteam-results', 'results.db')
  const candidatePath = join(snapshot, 'data', 'redteam-results', 'results.db')
  const statePath = conflictStatePath(livePath)
  const read = readConflictState(statePath)
  if (!read.exists) throw new Error('没有待确认的桌面合并冲突记录')
  if (read.error) throw new Error('冲突状态文件损坏，无法确认：' + read.error)
  const state = read.state
  const tableName = String(table || '')
  const spec = MERGE_TABLES.find(item => item.name === tableName)
  if (!spec) throw new Error('不支持确认该表的合并冲突：' + tableName)
  const normalizedKey = normalizeConflictKey(key)
  const index = state.unresolved.findIndex(item => item.table === tableName
    && (item.key || []).map(String).join('\0') === normalizedKey.join('\0'))
  if (index < 0) throw new Error('未找到对应的未确认冲突')
  const conflict = state.unresolved[index]
  const choice = normalizeResolution(resolution)
  if (!existsSync(candidatePath)) throw new Error('候选安全快照数据库不存在，无法核对冲突版本')

  const live = new DatabaseSync(livePath, { readOnly: false })
  const candidate = new DatabaseSync(candidatePath, { readOnly: true })
  try {
    const columns = Array.isArray(conflict.columns) && conflict.columns.length
      ? conflict.columns
      : columnsOf(live, tableName)
    const keySql = spec.key.map(column => `${quote(column)}=?`).join(' AND ')
    const selectSql = `SELECT ${columns.map(quote).join(',')} FROM ${quote(tableName)} WHERE ${keySql}`
    const liveRow = live.prepare(selectSql).get(...normalizedKey)
    const candidateRow = candidate.prepare(selectSql).get(...normalizedKey)
    if (!liveRow) throw new Error('当前库中已找不到该冲突记录，请重新生成合并报告')
    if (!candidateRow) throw new Error('候选安全快照中已找不到该冲突记录，请重新生成合并报告')
    if (sha(canonical(liveRow, columns)) !== conflict.baseSha256)
      throw new Error('冲突基线已变化，请重新生成合并报告后再确认')
    if (sha(canonical(candidateRow, columns)) !== conflict.candidateSha256)
      throw new Error('候选冲突版本已变化，请重新生成合并报告后再确认')

    if (choice === 'accept-candidate') {
      if (!state.baseSnapshot || !existsSync(state.baseSnapshot))
        throw new Error('缺少合并前安全副本，拒绝用候选版本覆盖当前记录')
      const nonKey = columns.filter(column => !spec.key.includes(column))
      live.exec('BEGIN IMMEDIATE')
      try {
        if (nonKey.length) {
          const assignments = nonKey.map(column => `${quote(column)}=excluded.${quote(column)}`).join(',')
          const sql = `INSERT INTO ${quote(tableName)} (${columns.map(quote).join(',')})
            VALUES (${columns.map(() => '?').join(',')})
            ON CONFLICT(${spec.key.map(quote).join(',')}) DO UPDATE SET ${assignments}`
          live.prepare(sql).run(...columns.map(column => candidateRow[column] ?? null))
        }
        live.exec('COMMIT')
      } catch (error) {
        try { live.exec('ROLLBACK') } catch { /* rollback */ }
        throw new Error('人工确认候选版本失败，已回滚：' + String(error?.message || error))
      }
    }

    const resolvedEntry = {
      table: tableName,
      key: normalizedKey,
      keyColumns: spec.key,
      columns,
      resolution: choice,
      actor: String(actor || 'desktop-user'),
      note: String(note || ''),
      resolvedAt: new Date(now).toISOString(),
      baseSha256: conflict.baseSha256,
      candidateSha256: conflict.candidateSha256,
      baseSnapshot: state.baseSnapshot || null,
      candidateSnapshot: candidatePath,
      liveDatabase: livePath,
    }
    state.unresolved = state.unresolved.filter((_, i) => i !== index)
    state.resolved = [...(Array.isArray(state.resolved) ? state.resolved : []), resolvedEntry]
    state.updatedAt = new Date(now).toISOString()
    writeConflictState(statePath, state)
    return {
      status: 'confirmed',
      unblocked: state.unresolved.length === 0,
      remaining: state.unresolved.length,
      resolution: resolvedEntry,
      conflictStatePath: statePath,
    }
  } finally {
    try { live.close() } catch { /* ignore */ }
    try { candidate.close() } catch { /* ignore */ }
  }
}
