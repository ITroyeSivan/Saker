// Persistent recycle queue for permanent round purges.
//
// Database rows are removed in one transaction. Managed material copies are
// moved afterwards so a locked file never rolls back the round deletion. A
// receipt keeps the remaining paths, and each store open resumes the queue.
import fs from 'node:fs'
import path from 'node:path'

const managedFileOf = record => String(record?.file || record?.path || '').trim()

const normalizedPath = value => path.resolve(String(value || ''))

const samePath = (left, right) => normalizedPath(left).toLowerCase() === normalizedPath(right).toLowerCase()

function inside(child, parent) {
  const relative = path.relative(normalizedPath(parent), normalizedPath(child))
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}

export function managedMaterialsRoot(store) {
  if (!store?.dbPath || store.dbPath === ':memory:') return ''
  return path.resolve(path.dirname(path.dirname(store.dbPath)), 'redteam-results', 'materials')
}

/** Returns a managed-copy candidate, or null for an external path. */
export function managedPurgeCandidate(store, record) {
  const root = managedMaterialsRoot(store)
  const file = managedFileOf(record)
  if (!root || !file) return null
  const resolved = normalizedPath(file)
  if (!inside(resolved, root)) return null
  let bytes = 0
  let missing = false
  try { bytes = fs.statSync(resolved).size } catch { missing = true }
  return { path: resolved, bytes, missing }
}

/** A file is still live when any remaining material row points at it. */
export function managedFileStillReferenced(db, file) {
  const rows = db.prepare('SELECT record FROM business_materials').all()
  for (const row of rows) {
    let record
    try { record = JSON.parse(row.record) } catch { continue }
    const candidate = managedFileOf(record)
    if (candidate && samePath(candidate, file)) return true
  }
  return false
}

/**
 * Recheck both the live material table and the round-object snapshots before
 * touching a file. A retained round may have copied the same managed path into
 * a new material row while a purge receipt was waiting for retry or restart.
 */
export function managedFileReferencedByAnyRound(db, file) {
  if (managedFileStillReferenced(db, file)) return true
  try {
    const rows = db.prepare(`SELECT record FROM saker_round_objects
      WHERE object_kind='material'`).all()
    for (const row of rows) {
      let record
      try { record = JSON.parse(row.record) } catch { continue }
      const candidate = managedFileOf(record)
      if (candidate && samePath(candidate, file)) return true
    }
  } catch { /* older stores may not have the round-object table */ }
  return false
}

export function purgeFileCandidates(store, records) {
  const root = managedMaterialsRoot(store)
  if (!root) return []
  const found = new Map()
  for (const record of records || []) {
    const candidate = managedPurgeCandidate(store, record)
    if (!candidate) continue
    const key = candidate.path.toLowerCase()
    const previous = found.get(key)
    if (!previous || (!previous.missing && candidate.missing)) found.set(key, candidate)
  }
  return [...found.values()]
}

function writeReceiptState(db, purgeId, pending, summary) {
  const row = db.prepare('SELECT receipt FROM saker_purge_receipts WHERE purge_id=?').get(purgeId)
  if (!row) return
  let receipt = {}
  try { receipt = JSON.parse(row.receipt) || {} } catch { receipt = {} }
  receipt.fileRecycle = summary
  db.prepare(`UPDATE saker_purge_receipts SET pending_files=?,status=?,receipt=?,updated_at=? WHERE purge_id=?`)
    .run(JSON.stringify(pending), pending.length ? 'pending-files' : 'completed',
      JSON.stringify(receipt), Date.now(), purgeId)
}

/**
 * Move pending managed files into a per-purge archive. External paths never
 * enter the queue. A failed rename stays pending and is retried on next open.
 */
export function recyclePurgeFiles(store, purgeId) {
  const id = String(purgeId || '').trim()
  if (!id) return { purgeId: '', moved: 0, bytes: 0, remaining: 0, targetDir: '', skipped: [], errors: [] }
  const row = store.db.prepare('SELECT * FROM saker_purge_receipts WHERE purge_id=?').get(id)
  if (!row) throw Object.assign(new Error('清理凭据不存在'), { code: 'PURGE_NOT_FOUND' })
  let pending = []
  try { pending = JSON.parse(row.pending_files || '[]') } catch { pending = [] }
  if (!Array.isArray(pending)) pending = []
  const root = managedMaterialsRoot(store)
  const targetDir = root ? path.join(path.dirname(root), 'materials-trash', id) : ''
  let moved = 0
  let bytes = 0
  const remaining = []
  const skipped = []
  const errors = []
  if (targetDir && pending.length) {
    try { fs.mkdirSync(targetDir, { recursive: true }) }
    catch (error) {
      const message = String(error?.message || error)
      for (const item of pending) {
        remaining.push({ ...item, error: message })
        errors.push({ path: String(item?.path || ''), reason: message })
      }
      const summary = { at: Date.now(), moved, bytes, remaining: remaining.length, targetDir,
        skipped, errors: errors.slice(0, 50) }
      try { writeReceiptState(store.db, id, remaining, summary) } catch { /* keep the queue for retry */ }
      return { purgeId: id, moved, bytes, remaining: remaining.length, targetDir,
        skipped, errors: summary.errors }
    }
  }
  for (const item of pending) {
    const file = normalizedPath(item?.path || '')
    if (!root || !inside(file, root)) {
      errors.push({ path: String(item?.path || ''), reason: 'outside-managed-materials' })
      continue
    }
    if (managedFileReferencedByAnyRound(store.db, file)) {
      skipped.push({ path: file, reason: 'referenced-by-retained-round' })
      continue
    }
    let stat = null
    try { stat = fs.statSync(file) } catch { stat = null }
    if (!stat) {
      moved += 1
      continue
    }
    let target = path.join(targetDir, path.basename(file))
    let suffix = 1
    while (fs.existsSync(target)) {
      target = path.join(targetDir, path.basename(file) + '.' + suffix)
      suffix += 1
    }
    try {
      fs.renameSync(file, target)
    } catch (renameError) {
      if (renameError?.code === 'EXDEV') {
        try {
          fs.copyFileSync(file, target)
          fs.unlinkSync(file)
        } catch (crossVolumeError) {
          remaining.push({ ...item, path: file, bytes: stat.size, error: String(crossVolumeError?.message || crossVolumeError) })
          errors.push({ path: file, reason: String(crossVolumeError?.message || crossVolumeError) })
          continue
        }
      } else {
        remaining.push({ ...item, path: file, bytes: stat.size, error: String(renameError?.message || renameError) })
        errors.push({ path: file, reason: String(renameError?.message || renameError) })
        continue
      }
    }
    // A writer can add a retained-round reference between the pre-check and
    // rename. Recheck after the move and put the file back if that happened.
    if (managedFileReferencedByAnyRound(store.db, file)) {
      try {
        fs.renameSync(target, file)
        skipped.push({ path: file, reason: 'referenced-by-retained-round-restored' })
      } catch (restoreError) {
        remaining.push({ ...item, path: file, bytes: stat.size,
          trashPath: target, error: 'referenced-after-move; restore failed: ' + String(restoreError?.message || restoreError) })
        errors.push({ path: file, reason: 'referenced-after-move; restore failed' })
      }
      continue
    }
    moved += 1
    bytes += stat.size
  }
  const summary = {
    at: Date.now(),
    moved,
    bytes,
    remaining: remaining.length,
    targetDir,
    skipped,
    errors: errors.slice(0, 50),
  }
  try { writeReceiptState(store.db, id, remaining, summary) } catch { /* keep the queue for retry */ }
  return { purgeId: id, moved, bytes, remaining: remaining.length, targetDir, skipped, errors: summary.errors }
}

export function listPendingPurgeFiles(store, { attempt = true } = {}) {
  if (attempt) {
    for (const row of store.db.prepare(`SELECT purge_id FROM saker_purge_receipts
      WHERE status IN ('pending-files','recycling') ORDER BY created_at`).all()) {
      try { recyclePurgeFiles(store, row.purge_id) } catch { /* keep the receipt for retry */ }
    }
  }
  const rows = store.db.prepare(`SELECT * FROM saker_purge_receipts
    WHERE status IN ('pending-files','recycling') ORDER BY created_at`).all()
  return rows.map(row => {
    let pending = []
    let receipt = {}
    try { pending = JSON.parse(row.pending_files || '[]') } catch { pending = [] }
    try { receipt = JSON.parse(row.receipt || '{}') } catch { receipt = {} }
    if (!Array.isArray(pending)) pending = []
    return {
      purgeId: row.purge_id,
      rootId: row.root_id,
      startedAt: Number(row.started_at) || 0,
      status: row.status,
      pendingFiles: pending.length,
      bytes: pending.reduce((sum, item) => sum + (Number(item?.bytes) || 0), 0),
      files: pending.slice(0, 100).map(item => ({ path: item.path, bytes: Number(item.bytes) || 0,
        materialId: item.materialId || '', ownerId: item.ownerId || '', error: item.error || '' })),
      title: String(receipt.title || ''),
      fileRecycle: receipt.fileRecycle || null,
      updatedAt: Number(row.updated_at) || 0,
    }
  })
}

export function resumePendingPurgeFiles(store) {
  try { return listPendingPurgeFiles(store, { attempt: true }) } catch { return [] }
}
