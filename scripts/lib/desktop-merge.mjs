// Compare a restored (older) Saker database with the pre-restore safety
// snapshot and merge additive rows by stable primary keys. Existing rows are
// never overwritten: differences are reported as conflicts for manual review.
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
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

const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const canonical = (row, columns) => JSON.stringify(columns.map(column => row[column] ?? null))
const quote = name => '"' + String(name).replaceAll('"', '""') + '"'

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(row => String(row.name))
}

function rowMap(db, table, key, columns) {
  const map = new Map()
  if (!columns.length) return map
  const rows = db.prepare(`SELECT ${columns.map(quote).join(',')} FROM ${quote(table)} ORDER BY ${key.map(quote).join(',')}`).all()
  for (const row of rows) map.set(key.map(column => String(row[column] ?? '')).join('\0'), row)
  return map
}

export function inspectDesktopMerge({ home, safety, apply = false, now = Date.now() } = {}) {
  const root = resolve(String(home || ''))
  const snapshot = resolve(String(safety || ''))
  const livePath = join(root, 'redteam-results', 'results.db')
  const candidatePath = join(snapshot, 'data', 'redteam-results', 'results.db')
  const base = {
    schema: 'saker.desktop-merge/1',
    home: root, safety: snapshot, apply: apply === true, writes: 0,
    inserted: [], conflicts: [], blocked: false, reasons: [], tables: [],
  }
  if (!existsSync(livePath) || !existsSync(candidatePath))
    return { ...base, status: 'not-applicable', reasons: ['缺少恢复后数据库或回退前安全快照数据库'] }
  let live, candidate
  try {
    live = new DatabaseSync(livePath, { readOnly: apply !== true })
    candidate = new DatabaseSync(candidatePath, { readOnly: true })
    const plan = []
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
        } else if (canonical(existing, common) !== canonical(row, common)) {
          conflicts += 1
          base.conflicts.push({
            table: spec.name, key: key.split('\0'), baseSha256: sha(canonical(existing, common)),
            candidateSha256: sha(canonical(row, common)), resolution: 'manual-required',
          })
        } else skipped += 1
      }
      base.tables.push({ table: spec.name, candidates: candidateRows.size, inserts, conflicts, skipped })
    }
    if (base.blocked || !apply) {
      return { ...base, status: base.blocked ? 'blocked' : (base.conflicts.length ? 'plan-with-conflicts' : 'plan'),
        plannedInserts: plan.length }
    }
    const safetyCopy = join(snapshot, `merge-preapply-${new Date(now).toISOString().replace(/[:.]/g, '-')}.db`)
    if (!existsSync(safetyCopy)) live.exec(`VACUUM INTO ${quote(safetyCopy).replaceAll('"', "'")}`)
    live.exec('BEGIN IMMEDIATE')
    try {
      for (const entry of plan) {
        const marks = entry.columns.map(() => '?').join(',')
        live.prepare(`INSERT INTO ${quote(entry.table)} (${entry.columns.map(quote).join(',')}) VALUES (${marks})`)
          .run(...entry.columns.map(column => entry.row[column] ?? null))
        base.inserted.push({ table: entry.table, key: entry.key.split('\0') })
        base.writes += 1
      }
      live.exec('COMMIT')
    } catch (error) {
      try { live.exec('ROLLBACK') } catch { /* already rolled back */ }
      base.blocked = true
      base.reasons.push('合并写入失败，已回滚：' + String(error?.message || error))
      base.writes = 0
      base.inserted = []
    }
    base.status = base.blocked ? 'blocked' : base.conflicts.length ? 'merged-with-conflicts' : (base.writes ? 'merged' : 'noop')
    base.reportFile = join(snapshot, 'merge-report.json')
    writeFileSync(base.reportFile, JSON.stringify(base, null, 2) + '\n', 'utf8')
    return base
  } finally {
    try { live?.close() } catch { /* ignore */ }
    try { candidate?.close() } catch { /* ignore */ }
  }
}

